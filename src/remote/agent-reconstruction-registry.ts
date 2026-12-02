import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { fetchMetadata } from "./agent-update-http.js";

const registry = "https://registry.npmjs.org/";
const referenceSchema = z.strictObject({
  name: z.string().min(1).max(256),
  version: z.string().min(1).max(128),
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u),
  resolved: z.string().max(2048),
});
export type RegistryReference = z.infer<typeof referenceSchema>;
const keySchema = z.object({
  keyid: z.string().min(1).max(256),
  keytype: z.literal("ecdsa-sha2-nistp256"),
  scheme: z.literal("ecdsa-sha2-nistp256"),
  key: z.string().min(1).max(512),
  expires: z.iso.datetime().nullable(),
});
const keysSchema = z.object({ keys: z.array(keySchema).min(1).max(16) });
const signatureSchema = z.object({
  keyid: z.string().min(1).max(256),
  sig: z.string().min(1).max(512),
});
const metadataSchema = z.object({
  name: z.string(),
  version: z.string(),
  dist: z.object({
    integrity: z.string(),
    tarball: z.string(),
    signatures: z.array(signatureSchema).min(1).max(16),
  }),
});
const receiptSchema = z.strictObject({
  schema: z.literal(1),
  keys: keysSchema.shape.keys,
  packages: z
    .array(z.strictObject({ reference: referenceSchema, signature: signatureSchema }))
    .min(1)
    .max(2000),
});
type Receipt = z.infer<typeof receiptSchema>;
type RegistryKey = z.infer<typeof keySchema>;
type Signature = z.infer<typeof signatureSchema>;

function identity(ref: RegistryReference): string {
  return ref.name + "@" + ref.version;
}
function uniqueReferences(refs: RegistryReference[]): RegistryReference[] {
  const unique = new Map<string, RegistryReference>();
  for (const raw of refs) {
    const ref = referenceSchema.parse(raw);
    const key = identity(ref);
    const previous = unique.get(key);
    if (previous && (previous.integrity !== ref.integrity || previous.resolved !== ref.resolved))
      throw new Error("Conflicting registry lock integrity");
    unique.set(key, ref);
  }
  if (unique.size < 1 || unique.size > 2000)
    throw new Error("Registry signature count outside permitted bounds");
  return [...unique.keys()]
    .sort((a, b) => a.localeCompare(b, "en-US"))
    .map((key) => unique.get(key)!);
}
function publicKeys(keys: RegistryKey[]) {
  const result = new Map<string, ReturnType<typeof createPublicKey>>();
  for (const entry of keys) {
    if (result.has(entry.keyid)) throw new Error("Duplicate registry signing key");
    const key = createPublicKey({
      key: Buffer.from(entry.key, "base64"),
      format: "der",
      type: "spki",
    });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
      throw new Error("Unsupported registry signing key");
    result.set(entry.keyid, key);
  }
  return result;
}
function matchesSignature(
  ref: RegistryReference,
  signature: Signature,
  keys: ReturnType<typeof publicKeys>,
): boolean {
  const key = keys.get(signature.keyid);
  if (!key) return false;
  const bytes = Buffer.from(signature.sig, "base64");
  return (
    bytes.length > 0 &&
    bytes.toString("base64") === signature.sig &&
    verify("sha256", Buffer.from(identity(ref) + ":" + ref.integrity), key, bytes)
  );
}

/** Bind exact lock digests to the public registry's ECDSA signatures.
 * This supplements npm audit signatures, which is still required for its
 * historical-key/provenance verification. The retained key snapshot is
 * historical local evidence, not a fresh revocation or expiry check. */
export async function captureRegistrySignatures(
  refs: RegistryReference[],
  fetcher: typeof fetch,
): Promise<Receipt> {
  const references = uniqueReferences(refs);
  const deadline = AbortSignal.timeout(120_000);
  const boundedFetch: typeof fetch = (input, init) =>
    fetcher(input, {
      ...init,
      signal: AbortSignal.any(init?.signal ? [deadline, init.signal] : [deadline]),
    });
  const { keys } = keysSchema.parse(await fetchMetadata(registry + "-/npm/v1/keys", boundedFetch));
  const trusted = publicKeys(keys);
  const packages: Receipt["packages"] = [];
  for (let index = 0; index < references.length; index += 8) {
    const batch = await Promise.all(
      references.slice(index, index + 8).map(async (reference) => {
        const metadata = metadataSchema.parse(
          await fetchMetadata(
            registry +
              encodeURIComponent(reference.name) +
              "/" +
              encodeURIComponent(reference.version),
            boundedFetch,
          ),
        );
        if (
          metadata.name !== reference.name ||
          metadata.version !== reference.version ||
          metadata.dist.integrity !== reference.integrity ||
          metadata.dist.tarball !== reference.resolved
        )
          throw new Error("Registry metadata does not match lock integrity");
        const signature = metadata.dist.signatures.find((candidate) =>
          matchesSignature(reference, candidate, trusted),
        );
        if (!signature) throw new Error("Registry signature does not match lock integrity");
        return { reference, signature };
      }),
    );
    packages.push(...batch);
  }
  return receiptSchema.parse({ schema: 1, keys, packages });
}

export function verifyRetainedRegistrySignatures(raw: unknown, refs: RegistryReference[]): void {
  const receipt = receiptSchema.parse(raw);
  const references = uniqueReferences(refs);
  if (receipt.packages.length !== references.length)
    throw new Error("Registry receipt does not match lock");
  const keys = publicKeys(receipt.keys);
  for (const [index, expected] of references.entries()) {
    const actual = receipt.packages[index]!;
    if (
      JSON.stringify(actual.reference) !== JSON.stringify(expected) ||
      !matchesSignature(expected, actual.signature, keys)
    )
      throw new Error("Registry receipt integrity mismatch");
  }
}
