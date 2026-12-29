export function HowToPlay({ cfg }) {
  const collections = cfg?.collections?.filter((c) => c.allowed).map((c) => c.name).join(", ") || "Planet Zephyros collections";
  return (
    <div className="how">
      <section>
        <h3>1. Build a team of 3</h3>
        <p>
          Pick three NFTs from your wallet ({collections}). Their order matters: your card 1 fights your opponent&apos;s card 1, and so on.
        </p>
        <ul>
          <li>No duplicate characters (the same name with a different number counts as a duplicate).</li>
          <li>Each rare background (Gold, Silver, Verdant Green, Rose Gold, Aether Purple) at most once per team.</li>
          <li>All three from one faction (Verdant Kin + Verdant Queen, or Aether Scions) gives +10% attack to every card.</li>
        </ul>
      </section>
      <section>
        <h3>2. Create or join a clash</h3>
        <p>
          <b>League</b>: pay a small entry (the same USD value in CORE or CLUB) into the weekly pot. Most wins by Monday 00:00 UTC takes 60% /
          20% / 10%; 5% of every pot is burned and 5% funds marketing.
        </p>
        <p>
          <b>Staked</b>: stake any amount of CORE or CLUB; your opponent matches it in the same token. Winner takes the pot (a {cfg ? cfg.feeBps / 100 : 4}% fee applies
          to bigger pots: half is burned, half funds marketing).
        </p>
        <p>Creating a clash keeps your team hidden. Joining shows your team openly — that&apos;s the trade for choosing your opponent.</p>
      </section>
      <section>
        <h3>3. The battle happens by itself</h3>
        <p>
          As soon as someone joins, the hidden team is revealed and the result is settled on-chain automatically — one transaction per player, no
          files to save, no coming back to reveal.
        </p>
        <p>
          Each round, a card&apos;s attack + agility hits the other card&apos;s defense + vitality; whatever gets through comes off its CORE. More CORE
          left wins the round (ties go to the higher total stats). Best of 3; a 1–1 split goes to whoever won their rounds by more.
        </p>
      </section>
      <section>
        <h3>Good to know</h3>
        <ul>
          <li>Keep your team&apos;s NFTs in your wallet (and off marketplaces) until the battle is settled — a team you no longer own forfeits.</li>
          <li>You can cancel your own clash for a full refund any time before someone joins.</li>
          <li>Everything is on Electroneum; you need a little ETN for gas.</li>
        </ul>
      </section>
    </div>
  );
}
