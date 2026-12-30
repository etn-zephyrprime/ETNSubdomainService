// "Wk1 Battle 2" for league battles (named by the week they're joined in), "#5" for staked ones.
// An open league battle has no number yet: "Open".
export function battleName(game) {
  const l = game?.leagueLabel;
  if (l) return `Wk${l.week} Battle ${l.battle}`;
  if (game?.mode === "league" && !game?.joinedAt) return "Open";
  return `#${game?.id}`;
}
