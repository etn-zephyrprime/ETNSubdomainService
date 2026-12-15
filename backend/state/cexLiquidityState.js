import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

// The public cache cexLiquidity.js maintains — ETN order-book depth per CEX — powering the CEX
// Balances tab's liquidity card. Same bucket/credentials/shape convention as this backend's other
// caches (e.g. cexBalanceHistoryState.js, which this is a close sibling of).
const CACHE_KEY = "cex-liquidity.json";

let cachedR2Client = null;
function getR2Client() {
  if (cachedR2Client) return cachedR2Client;
  if (!process.env.R2_ENDPOINT || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    return null;
  }
  cachedR2Client = new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  return cachedR2Client;
}

/** Publishes `{ venues, bandPct, updatedAt }`. Short cache lifetime — order books move quickly. */
export async function setCexLiquidityCache(data) {
  const r2 = getR2Client();
  if (!r2) return;

  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: CACHE_KEY,
      Body: JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2),
      ContentType: "application/json",
      CacheControl: "public, max-age=60",
    })
  );
}
