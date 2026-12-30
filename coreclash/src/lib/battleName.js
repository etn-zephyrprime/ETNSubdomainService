// "Wk1 Battle 2" for league battles (numbered per league week by the backend), "#5" for staked ones.
export function battleName(game) {
  const l = game?.leagueLabel;
  return l ? `Wk${l.week} Battle ${l.battle}` : `#${game?.id}`;
}
