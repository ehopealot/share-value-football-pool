// Synthetic, not the real NFL schedule. Each row is one week of HOME-AWAY pairs.
// Columns A–E are the five Super Contest games; B opens Thursday, A closes Monday.
const matchups = [
  "TEN-BAL TB-SEA LAR-DET ATL-CAR MIN-DEN SF-CLE DAL-KC NE-GB LV-NYJ CIN-NO HOU-MIA ARI-BUF WAS-CHI JAX-PHI IND-NYG PIT-LAC",
  "LAR-PIT KC-SF LV-NYG BUF-DEN NYJ-CAR ARI-LAC CIN-NE NO-JAX DET-SEA PHI-CLE DAL-ATL TB-BAL HOU-MIN GB-MIA IND-CHI TEN-WAS",
  "LAC-DEN DET-PIT GB-MIN NYG-CAR CHI-LV NE-JAX NYJ-DAL ARI-LAR WAS-TB ATL-SF KC-PHI SEA-BAL CLE-NO HOU-BUF MIA-CIN TEN-IND",
  "CAR-CHI KC-NO GB-BUF PHI-ATL LV-TEN SF-NYJ DAL-NYG WAS-SEA JAX-MIA TB-IND HOU-LAC CIN-MIN NE-CLE BAL-DET ARI-PIT LAR-DEN",
  "DAL-CHI CIN-BUF CLE-MIA BAL-WAS LV-TB HOU-LAR JAX-MIN NYJ-PHI KC-NE NYG-SF SEA-IND ARI-DET LAC-GB",
  "TB-CAR BAL-IND CIN-LAC NO-NYJ DET-WAS CLE-MIN PIT-HOU LV-SEA NE-ATL CHI-SF BUF-JAX DEN-ARI NYG-PHI TEN-DAL LAR-GB",
  "DEN-DET HOU-ARI SF-TEN ATL-MIA CHI-PHI SEA-CAR NO-NYG CIN-LAR NYJ-NE CLE-BUF MIN-KC BAL-LV WAS-IND GB-PIT DAL-TB",
  "CLE-LAC PHI-TEN DET-IND NYJ-MIA NYG-NE PIT-CIN KC-BUF CHI-NO MIN-ATL ARI-GB CAR-BAL TB-SF DEN-HOU LAR-JAX DAL-SEA",
  "SF-SEA NYG-MIA HOU-DET NYJ-MIN NO-TEN ARI-CIN GB-DEN IND-LV JAX-PIT WAS-CAR BUF-ATL CLE-LAR LAC-KC TB-PHI",
  "JAX-ARI NYJ-BUF MIA-CHI MIN-NYG WAS-DAL BAL-SF NO-TB DET-LV LAC-ATL CLE-PIT TEN-NE CAR-IND LAR-KC DEN-CIN",
  "HOU-CIN SEA-NO NYJ-LAC LV-CAR CHI-MIN PHI-BAL IND-DAL GB-DET KC-PIT DEN-JAX LAR-ATL TB-NE SF-WAS TEN-MIA",
  "DET-CAR ARI-KC WAS-PHI NO-BAL BUF-CHI NE-SEA PIT-ATL NYG-LAC GB-CIN TEN-MIN DAL-LV TB-MIA HOU-JAX DEN-CLE",
  "PIT-NYJ LV-SF IND-PHI CHI-LAC NYG-LAR SEA-MIA NE-BAL ATL-ARI BUF-TEN NO-WAS KC-DEN CAR-DAL CLE-HOU JAX-GB",
  "LV-PHI BUF-TB WAS-NE IND-NO ATL-DEN GB-CLE MIN-SEA CHI-LAR BAL-MIA ARI-NYJ DAL-DET TEN-LAC JAX-CIN HOU-KC PIT-NYG SF-CAR",
  "CIN-CLE BAL-MIN NE-IND WAS-MIA NYJ-DEN KC-GB ATL-HOU BUF-SEA ARI-NYG LAC-TB CAR-PHI TEN-LAR PIT-CHI LV-NO DAL-SF DET-JAX",
  "CHI-ARI BAL-BUF ATL-GB IND-MIA MIN-WAS HOU-NYJ TEN-PIT SF-DET CAR-NO LV-NE DEN-NYG LAC-SEA CIN-KC TB-LAR DAL-PHI CLE-JAX",
  "MIA-LV NYJ-GB NE-CAR SEA-LAR NYG-HOU IND-MIN WAS-BUF LAC-BAL TEN-ARI SF-PHI CHI-DEN DAL-NO DET-CLE CIN-ATL JAX-KC TB-PIT",
  "IND-SF ATL-NO NE-CHI PHI-SEA GB-HOU NYG-BUF WAS-LV KC-MIA BAL-DAL ARI-CLE LAC-JAX LAR-NYJ TB-MIN TEN-CAR DEN-PIT DET-CIN",
];

export const weeks = matchups.map((row, index) => {
  const number = index + 1;
  // Week 8 crosses the Pacific fall-back between Thursday and Sunday.
  const beforeSunday = number <= 8 ? 7 : 8;
  const fromSunday = number < 8 ? 7 : 8;
  const at = (day: number, hour: number, minute = 0) =>
    new Date(Date.UTC(2026, 8, 9 + 7 * index + day, hour, minute)).toISOString();
  const publishAt = at(0, 12 + beforeSunday);
  const games = row.split(" ").map((pair, slot) => {
    const [home, away] = pair.split("-");
    const id = `sim-2026-${number}-${"ABCDEFGHIJKLMNOP"[slot]}`;
    const homeLine = [-3, -2.5, -3, 3.5, -6.5][slot] ?? -1.5;
    let kickoff = at(4, (slot % 2 ? 10 : 13) + fromSunday);
    if (slot === 0) kickoff = at(5, 17 + fromSunday, 15);
    if (slot === 1) kickoff = at(1, 17 + beforeSunday, 20);
    if (slot === 2 && number === 8) kickoff = at(4, 6 + fromSunday, 30);
    return { id, home, away, homeLine, kickoff };
  });
  return { number, publishAt, games };
});

export type Week = typeof weeks[number];

// Reviewed rollover fixture: preserve NFL weekdays; there is no 2027 feed or answer key.
export const replaySeasonYear = 2026;
export const rolloverSeasonYear = 2027;
const nextYear = (at: string) => new Date(Date.parse(at) + 364 * 86_400_000).toISOString();
export const rolloverWeeks: Week[] = weeks.map(week => ({
  number: week.number,
  publishAt: nextYear(week.publishAt),
  games: week.games.map(game => ({ ...game, id: game.id.replace("2026", "2027"), kickoff: nextYear(game.kickoff) })),
}));
