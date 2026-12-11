const byId = id => document.getElementById(id);
const cells = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
const lines = ["abc", "def", "ghi", "adg", "beh", "cfi", "aei", "ceg"];
const emptyBoard = () => Object.fromEntries(cells.map(cell => [cell, ""]));
const newRound = round => ({ board: emptyBoard(), turn: "X", round });
const roomCodePattern = /^[a-f0-9]{32}$/;
let local = newRound(1);
let room = null;
let online = null;
let unsubscribe = null;
let busy = false;
let sdkPromise = null;

const buttons = cells.map((cell, index) => {
  const button = document.createElement("button");
  button.type = "button";
  button.addEventListener("click", () => play(cell));
  byId("board").append(button);
  return button;
});

function outcome(board) {
  for (const mark of ["X", "O"]) {
    if (lines.some(line => Array.from(line).every(cell => board[cell] === mark))) {
      return `${mark} wins!`;
    }
  }
  return cells.every(cell => board[cell]) ? "It's a draw!" : "";
}

function playerMark(game) {
  if (game.x === online.uid) return "X";
  if (game.o === online.uid) return "O";
  return "";
}

function render() {
  const game = room?.game || local;
  const result = outcome(game.board);
  const mark = room ? playerMark(game) : "";
  const canMove = !room || (game.o && game.turn === mark);
  let status = result || `${game.turn}'s turn`;
  if (room && !game.o) status = "Waiting for your friend to join. You’re X.";
  if (room && game.o) status += ` You’re ${mark}.`;
  byId("status").textContent = status;

  buttons.forEach((button, index) => {
    const value = game.board[cells[index]];
    button.textContent = value;
    button.disabled = Boolean(value || result || !canMove || busy);
    button.setAttribute("aria-label", `Square ${index + 1}, ${value || "empty"}`);
  });

  byId("lobby").hidden = Boolean(room);
  byId("invite").hidden = !room;
  byId("leave").hidden = !room;
  byId("leave").disabled = busy;
  byId("create").disabled = busy;
  byId("join").disabled = busy;
  byId("restart").textContent = room ? "Play again" : "Restart";
  byId("restart").disabled = busy || Boolean(room && !result);
}

function notice(message = "") {
  byId("notice").textContent = message;
  byId("notice").hidden = !message;
}

async function onlineAction(action) {
  if (busy) return;
  busy = true;
  notice();
  render();
  try {
    await action();
  } catch (error) {
    const messages = {
      "permission-denied": "Firebase denied the request. Check that the game’s Firestore rules are published.",
      "auth/operation-not-allowed": "Enable Anonymous sign-in in Firebase Authentication.",
      "auth/unauthorized-domain": "Add your GitHub Pages hostname to Firebase Authorized domains.",
      "unavailable": "Couldn’t reach Firebase. Check your connection and try again."
    };
    notice(messages[error.code] || error.message || "Something went wrong. Try again.");
  } finally {
    busy = false;
    render();
  }
}

function loadSdk() {
  sdkPromise ??= Promise.all([
    import("https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js")
  ]).catch(error => {
    sdkPromise = null;
    throw error;
  });
  return sdkPromise;
}

async function connect() {
  if (online) return;
  const config = window.firebaseConfig;
  if (!config?.apiKey || !config.projectId || !config.appId) {
    throw new Error("Online play needs a Firebase web app config in firebase-config.js.");
  }
  const [appSdk, authSdk, dbSdk] = await loadSdk();
  const app = appSdk.getApps()[0] || appSdk.initializeApp(config);
  const auth = authSdk.getAuth(app);
  await auth.authStateReady();
  const user = auth.currentUser || (await authSdk.signInAnonymously(auth)).user;
  online = { uid: user.uid, db: dbSdk.getFirestore(app), ...dbSdk };
}

function roomRef(code) {
  return online.doc(online.db, "ticTacToeRooms", code);
}

function roomUrl(code = "") {
  const url = new URL(location.href);
  if (code) url.searchParams.set("room", code);
  else url.searchParams.delete("room");
  return url;
}

function enterRoom(code, game) {
  unsubscribe?.();
  room = { code, game };
  const url = roomUrl(code);
  history.replaceState(null, "", url);
  byId("room-code").value = code;
  byId("invite-code").textContent = code;
  byId("invite-link").href = url.href;
  unsubscribe = online.onSnapshot(roomRef(code), snapshot => {
    if (room?.code !== code || !snapshot.exists()) return;
    room.game = snapshot.data();
    render();
  }, () => notice("Updates stopped. Leave the room and rejoin from the invite link."));
}

function createRoom() {
  return onlineAction(async () => {
    await connect();
    const code = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, "0")).join("");
    const game = { ...newRound(1), x: online.uid, o: "", lastCell: "" };
    await online.setDoc(roomRef(code), game);
    enterRoom(code, game);
  });
}

function joinRoom(code) {
  return onlineAction(async () => {
    if (!roomCodePattern.test(code)) throw new Error("Enter the 32-character room code from your friend.");
    await connect();
    const ref = roomRef(code);
    const game = await online.runTransaction(online.db, async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error("Room not found. Ask your friend for a new invite.");
      const game = snapshot.data();
      if (playerMark(game)) return game;
      if (game.o) throw new Error("This room already has two players.");
      transaction.update(ref, { o: online.uid });
      return { ...game, o: online.uid };
    });
    enterRoom(code, game);
  });
}

function play(cell) {
  if (!room) {
    if (local.board[cell] || outcome(local.board)) return;
    local.board[cell] = local.turn;
    local.turn = local.turn === "X" ? "O" : "X";
    render();
    return;
  }
  const { code, game } = room;
  if (!game.o || game.turn !== playerMark(game) || game.board[cell] || outcome(game.board)) return;
  // Sending the full board and round lets the rules reject moves based on an old board.
  // Firestore shows the pending write locally and rolls it back if the server rejects it.
  return onlineAction(async () => {
    try {
      await online.updateDoc(roomRef(code), {
        board: { ...game.board, [cell]: game.turn },
        turn: game.turn === "X" ? "O" : "X",
        round: game.round,
        lastCell: cell
      });
    } catch (error) {
      if (error.code === "permission-denied") {
        throw new Error("This move wasn’t accepted. Check the updated board and whose turn it is.");
      }
      throw error;
    }
  });
}

byId("create").addEventListener("click", createRoom);
byId("join-form").addEventListener("submit", event => {
  event.preventDefault();
  return joinRoom(byId("room-code").value.trim().toLowerCase());
});
byId("restart").addEventListener("click", () => {
  if (!room) {
    local = newRound(1);
    render();
    return;
  }
  const { code, game: expected } = room;
  return onlineAction(() => online.runTransaction(online.db, async transaction => {
    const ref = roomRef(code);
    const game = (await transaction.get(ref)).data();
    if (game?.round === expected.round && outcome(game.board)) {
      transaction.update(ref, { ...newRound(game.round + 1), lastCell: "" });
    }
  }));
});
byId("leave").addEventListener("click", () => {
  unsubscribe?.();
  unsubscribe = null;
  room = null;
  byId("room-code").value = "";
  history.replaceState(null, "", roomUrl());
  notice();
  render();
});
byId("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(byId("invite-link").href);
    notice("Invite link copied.");
  } catch {
    notice("Copy the address from your browser’s address bar to share it.");
  }
});

const inviteCode = new URL(location.href).searchParams.get("room")?.toLowerCase();
if (inviteCode && roomCodePattern.test(inviteCode)) {
  byId("room-code").value = inviteCode;
  notice("Click Join game to play with your friend.");
}
render();
if (window.firebaseConfig?.projectId) void loadSdk().catch(() => {});
