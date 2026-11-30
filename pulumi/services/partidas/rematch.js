function rematchBlocked(match) {
  if (!match) return false;
  if (match.state === "lobby" || match.state === "running") return true;
  return match.resultStatus === "pending" || match.resultStatus === "none";
}

module.exports = { rematchBlocked };
