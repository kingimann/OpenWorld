// Extra visual-scripting nodes (the game's Assets/Studio/Scripting/ScriptNodesMore.cs).
//
// MORE_NODES is folded into scripts.js NODE_TYPES: type -> [inputs, outputs],
// kept in step with the game's ports. checkMoreNode checks the fields that the
// server cares about: variable and function names, keys from the Controls list,
// items for Item count / Take item, props for Spawn prop at, sunrise/sunset.
// Everything here is data only; the nodes run sandboxed in the game with step
// budgets, and anything that hands out items stays checked by scripts.js.

export const MORE_NODES = {
    // Math
    Power: [2, 1], Sqrt: [1, 1], Floor: [1, 1], Ceil: [1, 1], Sign: [1, 1], Sin: [1, 1], Cos: [1, 1], Tan: [1, 1], Atan2: [2, 1], Lerp: [3, 1],
    InverseLerp: [3, 1], SmoothStep: [3, 1], MoveTowards: [3, 1], Wrap: [2, 1], PingPong: [2, 1], Remap: [5, 1], Pi: [0, 1], RandomChance: [1, 1],
    // Vectors
    SubVector: [2, 1], ScaleVector: [2, 1], VectorLength: [1, 1], Normalize: [1, 1], Dot: [2, 1], Cross: [2, 1], LerpVector: [3, 1], Direction: [2, 1],
    ForwardOf: [1, 1], RotateVector: [2, 1], RandomPoint: [2, 1], Up: [0, 1],
    // Logic
    Contains: [2, 1], Xor: [2, 1], Select: [3, 1], Between: [3, 1],
    // Values
    TextLength: [1, 1], Upper: [1, 1], Lower: [1, 1], FormatNumber: [2, 1], ToNumber: [1, 1], TimeText: [1, 1],
    // Flow
    Switch: [2, 5], SwitchText: [5, 4], Repeat: [2, 3], ForEachPlayer: [2, 3], WaitUntil: [3, 2], WaitRandom: [3, 1], DoN: [2, 2],
    RandomBranch: [2, 4],
    // Functions
    Function: [1, 2], CallFunction: [3, 2], Return: [2, 0],
    // Variables
    GetObjectVar: [2, 1], SetObjectVar: [4, 1], GetSceneVar: [1, 1], SetSceneVar: [3, 1], ChangeSceneVar: [3, 1], ToggleVar: [2, 1], GetSaved: [1, 1],
    SetSaved: [4, 1],
    // Input
    OnKey: [2, 2], KeyHeld: [1, 1],
    // Gameplay
    OnPlayerHurt: [1, 3], OnPlayerJoin: [0, 2], OnPlayerLeave: [0, 2], OnNpcDown: [1, 2], PlayerCount: [0, 1], IsLocalPlayer: [1, 1],
    PlayerHealth: [1, 1], HasItem: [2, 1], TakeItem: [4, 2], IsDriving: [1, 1], VehicleSpeed: [1, 1], NpcsNear: [1, 1],
    // World
    OnHour: [1, 2], OnDayNight: [1, 2], OnWeather: [0, 2], OnLightning: [0, 2], TimeOfDay: [0, 1], ClockText: [0, 1], IsNight: [0, 1],
    Daylight: [0, 1], WeatherNow: [0, 1], RainAmount: [0, 1], WindOf: [0, 1],
    // Physics
    SetVelocity: [3, 1], AddTorque: [3, 1], SetGravity: [3, 1], Raycast: [3, 4], ObjectsNear: [1, 1],
    // Actions
    LookAt: [4, 1], SpawnAt: [3, 2], SpawnCopy: [3, 2], DestroyAfter: [3, 1],
    // Quests
    QuestStage: [1, 1], TrackQuest: [3, 1],
    // Objects
    SpawnedCount: [0, 1],
    // Cash (Money/StudioCashNodes.cs). The server pays and charges (scripts.js script_cash).
    GiveCash: [3, 1], TakeCash: [3, 2], HasCash: [2, 2],};
// Most dollars one Give cash / Take cash node moves at once.
export const CASH_NODE_MAX = 1000;

// Ready-made all-in-one gameplay nodes (the game's ScriptNodesGameplay.cs).
export const GAME_NODES = {
  KeyDoor: [4, 3], Pickup: [7, 2], Health: [4, 5], Spawner: [6, 4], Patrol: [5, 2], FollowPlayer: [3, 2], Checkpoint: [4, 4], CapturePoint: [4, 2],
  AddScore: [4, 1], GetScore: [2, 1], TopPlayer: [1, 2], GiveKey: [3, 1], TakeKey: [3, 1], HasKey: [2, 1], ResetGame: [2, 1],
  ScoreBoard: [3, 1], WinScore: [4, 2], Countdown: [5, 2], BigMessage: [5, 1], ShowCounter: [5, 1],
};
Object.assign(MORE_NODES, GAME_NODES);

// Event nodes besides the classic ones that a relayed player event starts
// (scripts.js only relays events a script listens for).
export const EVENT_NODES = { interact: ["KeyDoor"], enter: ["Pickup", "Checkpoint"], hit: ["Health"] };
export const listensMore = (ev, graph) => (EVENT_NODES[ev] || []).some((type) => graph.includes(`"${type}"`));
// Nodes that may ask the server for items (script_give): item in values[1], count in values[2].
export const GIVE_NODES = ["Give", "Pickup"];

export const SCRIPT_KEYS = ["Use", "Jump", "Attack", "Crouch", "Run", "Kick", "Point", "Wave", "Throw", "Drop"];
export const DAY_NIGHT = ["Sunrise", "Sunset"];

// Fields (by input port) that hold a variable or function name.
const NAME_FIELDS = {
  GetObjectVar: 1, SetObjectVar: 2, GetSceneVar: 0, SetSceneVar: 1, ChangeSceneVar: 1, ToggleVar: 1,
  GetSaved: 0, SetSaved: 1, Function: 0, CallFunction: 1,
};
// Ready-made fields that hold a key, score or race name (empty allowed).
const KIT_NAMES = {
  KeyDoor: [1], Pickup: [3, 5], Health: [2], Checkpoint: [3], CapturePoint: [3], AddScore: [1], GetScore: [0], TopPlayer: [0],
  GiveKey: [1], TakeKey: [1], HasKey: [0], ResetGame: [1], ScoreBoard: [0], WinScore: [0],
};
const CHOICES = { KeyDoor: { 2: ["No", "Yes"] }, Checkpoint: { 2: ["No", "Yes"] }, Patrol: { 3: ["Loop", "Back and forth"], 4: ["Yes", "No"] },
                  ScoreBoard: { 2: ["My score", "Top 3"] }, WinScore: { 3: ["Reset scores", "Keep scores"] } };
const varName = (s) => typeof s === "string" && /^[A-Za-z0-9 _]{1,24}$/.test(s);

// Returns an error message for a bad field, or null. values are already cleaned text.
export function checkMoreNode(type, values, { giveItems, propKinds, maxGive = 5 }) {
  if (!Object.hasOwn(MORE_NODES, type)) return null;
  const at = (i) => values[i];
  if (Object.hasOwn(NAME_FIELDS, type) && at(NAME_FIELDS[type]) != null && !varName(at(NAME_FIELDS[type])))
    return type.includes("Function") ? "Function names use letters, numbers and spaces." : "Variable names use letters, numbers and spaces.";
  if ((type === "OnKey" || type === "KeyHeld") && at(0) != null && !SCRIPT_KEYS.includes(at(0))) return "Unknown key.";
  if (type === "HasItem" && at(0) != null && !giveItems.includes(at(0))) return "Item count only knows plain supplies.";
  if (type === "TakeItem") {
    if (at(1) != null && !giveItems.includes(at(1))) return "Take item only takes plain supplies.";
    const count = Number(at(2) ?? "1");
    if (!Number.isFinite(count) || count < 1 || count > maxGive) return `Take item takes at most ${maxGive}.`;
  }
  if ((type === "GiveCash" || type === "TakeCash") && at(1) != null) {
    const n = Number(at(1));
    if (!Number.isInteger(n) || n < 1 || n > CASH_NODE_MAX) return `Cash nodes move $1 to $${CASH_NODE_MAX} at a time.`;
  }
  if (type === "SpawnAt" && at(1) != null && !propKinds.includes(at(1))) return "Unknown prop to spawn.";
  for (const i of KIT_NAMES[type] || []) if (at(i) != null && at(i) !== "" && !varName(at(i))) return "Key, score and race names use letters, numbers and spaces.";
  for (const [i, options] of Object.entries(CHOICES[type] || {})) if (at(i) != null && !options.includes(at(i))) return "That node has a choice it doesn't know.";
  if (type === "Pickup") {
    if (at(1) != null && at(1) !== "None" && !giveItems.includes(at(1))) return "Pickups only give plain supplies.";
    const count = Number(at(2) ?? "1");
    if (!Number.isFinite(count) || count < 1 || count > maxGive) return `Pickups give at most ${maxGive}.`;
  }
  if (type === "Spawner" && at(0) != null && !propKinds.includes(at(0))) return "Unknown prop to spawn.";
  if (type === "OnDayNight" && at(0) != null && !DAY_NIGHT.includes(at(0))) return "On sunrise/sunset needs Sunrise or Sunset.";
  return null;
}
