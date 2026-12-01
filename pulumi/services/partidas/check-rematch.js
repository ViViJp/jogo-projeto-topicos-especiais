const assert = require("assert");
const { rematchBlocked } = require("./rematch");

assert.equal(rematchBlocked({ state: "running", resultStatus: "pending" }), true);
assert.equal(rematchBlocked({ state: "lobby", resultStatus: "none" }), true);
assert.equal(rematchBlocked({ state: "finished", resultStatus: "pending" }), true);
assert.equal(rematchBlocked({ state: "finished", resultStatus: "confirmed" }), false);
assert.equal(rematchBlocked({ state: "finished", resultStatus: "disputed" }), false);
assert.equal(rematchBlocked({ state: "cancelled", resultStatus: "cancelled" }), false);
assert.equal(rematchBlocked({ state: "finished", resultStatus: "expired" }), false);
assert.equal(rematchBlocked(null), false);

console.log("rematch gate ok");
