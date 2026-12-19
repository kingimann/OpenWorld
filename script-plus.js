// More script nodes (the game's Assets/Studio/Scripting/ScriptNodesPlus.cs and
// ScriptModels.cs): On load, model animations, player quests, the Challenge
// minigame, and scripted objects that are models ("Model:<name>").
//
// Keep every type and port count in step with the game, and never rename a
// type or reorder ports once shipped.

export const PLUS_NODES = {
  // type: [inputs, outputs]
  OnLoad: [0, 1],                       // local event: every game runs it when it shows the object
  PlayModelAnim: [5, 1], StopModelAnim: [2, 1], SetModelAnimSpeed: [3, 1], ModelAnimPlaying: [2, 2],
  OnModelAnimDone: [1, 2],              // local event: a model finished an animation
  SetAnimParam: [4, 1], SpawnModel: [3, 2],
  QuestGiver: [6, 4], QuestStep: [4, 1], QuestState: [2, 2], ForgetQuest: [3, 1],
  Challenge: [4, 5],
};

// Player events these ready-made nodes listen for (relayed like On interact).
export const PLUS_EVENT_NODES = { interact: ["QuestGiver", "Challenge"] };
export const listensPlus = (ev, graph) => (PLUS_EVENT_NODES[ev] || []).some((type) => graph.includes(`"${type}"`));

// Nodes that may ask for items (script_give), with the item in values[1] and the count in values[2].
export const PLUS_GIVE_NODES = ["QuestGiver"];

// Model names: what a "Model:<name>" kind and Spawn model may use (the game
// shows a grey box for a model it doesn't have).
export const MODEL_PREFIX = "Model:";
const MODEL_NAME = /^[A-Za-z0-9 _-]{1,32}$/;
export const validModelName = (name) => typeof name === "string" && MODEL_NAME.test(name);
export const isModelKind = (kind) => typeof kind === "string" && kind.startsWith(MODEL_PREFIX) && validModelName(kind.slice(MODEL_PREFIX.length));

const YES_NO = ["No", "Yes"];
const nameOk = (s) => s == null || s === "" || /^[A-Za-z0-9 _]{1,24}$/.test(s);

// Checks one node's typed-in values; returns an error message or null.
export function checkPlusNode(type, values, { giveItems, maxGive = 5 }) {
  const at = (i) => values[i];
  const num = (i) => Number(at(i));
  switch (type) {
    case "PlayModelAnim":
      if (at(3) != null && !YES_NO.includes(at(3))) return "Loop is Yes or No.";
      return null;
    case "SpawnModel":
      if (at(1) != null && at(1) !== "" && !validModelName(at(1))) return "Model names use letters, numbers, spaces, - and _.";
      return null;
    case "QuestGiver": {
      const item = at(1) ?? "Apple";
      if (item !== "None" && !giveItems.includes(item)) return "Quest rewards can only be plain supplies.";
      const count = Number(at(2) ?? "1");
      if (!Number.isFinite(count) || count < 1 || count > maxGive) return `Quest rewards are at most ${maxGive}.`;
      if (at(5) != null && (!Number.isFinite(num(5)) || num(5) < 1 || num(5) > 1000)) return "A quest needs 1 to 1000 steps.";
      return null;
    }
    case "QuestStep":
      if (at(2) != null && at(2) !== "" && (!Number.isFinite(num(2)) || num(2) < 1 || num(2) > 100)) return "Quest step adds 1 to 100.";
      return null;
    case "Challenge":
      if (!nameOk(at(2))) return "Score names use letters, numbers and spaces.";
      if (at(1) != null && (!Number.isFinite(num(1)) || num(1) < 5 || num(1) > 600)) return "A challenge lasts 5 to 600 seconds.";
      return null;
  }
  return null;
}
