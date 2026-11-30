import type { DatabaseSync } from "node:sqlite";
import {
  captureVerifiedReleaseAttestation,
  verifyPublicReleaseAttestation,
  verifyRetainedReleaseAttestation,
  type AttestationCommand,
  type ReleaseAttestationEvidence,
} from "./agent-update-attestation.js";

export interface SupervisorVerificationOptions {
  mode: "online" | "offline";
  fetcher?: typeof fetch;
  command?: AttestationCommand;
}

export type SupervisorVerification =
  typeof verifyPublicReleaseAttestation | SupervisorVerificationOptions;

/** Cache belongs to the protected, exclusively owned local supervisor database.
 * Only independently verified online evidence can be imported. Offline replay
 * is explicit and never a fallback from an online rejection. */
export class SupervisorAttestationCache {
  constructor(
    private readonly db: DatabaseSync,
    private readonly options: SupervisorVerificationOptions,
  ) {
    if (options.mode === "online") {
      db.exec(
        "CREATE TABLE IF NOT EXISTS runtime_attestation_evidence (sha256 TEXT NOT NULL, source_sha TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY (sha256, source_sha))",
      );
    }
  }

  remember(evidence: ReleaseAttestationEvidence): void {
    if (this.options.mode !== "online")
      throw new Error("Cannot import attestation evidence offline");
    this.db
      .prepare(
        "INSERT INTO runtime_attestation_evidence (sha256, source_sha, evidence) VALUES (?, ?, ?) ON CONFLICT (sha256, source_sha) DO UPDATE SET evidence = excluded.evidence",
      )
      .run(evidence.sha256, evidence.sourceSha, JSON.stringify(evidence));
  }

  async verify(filename: string, sha256: string, sourceSha: string): Promise<void> {
    if (this.options.mode === "online") {
      const evidence = await captureVerifiedReleaseAttestation(
        filename,
        sha256,
        sourceSha,
        this.options.fetcher,
        this.options.command,
      );
      this.remember(evidence);
      return;
    }
    const table = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_attestation_evidence'",
      )
      .get();
    if (!table) throw new Error("No retained attestation evidence for offline recovery");
    const row = this.db
      .prepare(
        "SELECT evidence FROM runtime_attestation_evidence WHERE sha256 = ? AND source_sha = ? AND length(evidence) <= 16777216",
      )
      .get(sha256, sourceSha);
    if (typeof row?.evidence !== "string")
      throw new Error("No retained attestation evidence for offline recovery");
    await verifyRetainedReleaseAttestation(
      filename,
      sha256,
      sourceSha,
      JSON.parse(row.evidence),
      this.options.command,
    );
  }
}
