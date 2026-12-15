import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

// The public cache competitorLiquidity.js maintains — for-sale depth as a share of total supply for
// each competitor chain token, shown beside ETN on the CEX Balances tab. Same bucket/credentials/shape
// convention as cexLiquidityState.js, which this is a sibling of.
const CACHE_KEY = "competitor-liquidity.json";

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

/** Publishes `{ bandPct, competitors, updatedAt }`. */
export async function setCompetitorLiquidityCache(data) {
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
