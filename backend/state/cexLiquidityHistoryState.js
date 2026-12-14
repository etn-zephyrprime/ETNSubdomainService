import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

// Daily history of the CEX liquidity figures behind the CEX Balances tab's liquidity card. Same bucket,
// credentials and shape convention as cexLiquidityState.js, which this is a sibling of.
const CACHE_KEY = "cex-liquidity-history.json";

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

/** Reads the stored daily points, oldest first. Empty if never written. Throws on any other read error,
 * so a failed read can't be mistaken for "no history yet" and overwrite it. */
export async function getCexLiquidityHistory() {
  const r2 = getR2Client();
  if (!r2) return [];

  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: CACHE_KEY }));
    const parsed = JSON.parse(await res.Body.transformToString());
    return Array.isArray(parsed?.points) ? parsed.points : [];
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return [];
    throw err;
  }
}

/** Publishes `{ points, updatedAt }`. */
export async function setCexLiquidityHistory(points) {
  const r2 = getR2Client();
  if (!r2) return;

  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: CACHE_KEY,
      Body: JSON.stringify({ points, updatedAt: new Date().toISOString() }, null, 2),
      ContentType: "application/json",
      CacheControl: "public, max-age=300",
    })
  );
}
