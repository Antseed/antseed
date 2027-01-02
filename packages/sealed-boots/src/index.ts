import dgxSpark from './boots/dgx-spark.json' with { type: 'json' };

/**
 * A good boot of a sealed DGX Spark and the TPM chips it is for: the shape of
 * `SealedSparkReference` in @antseed/node, declared here so this package
 * depends on nothing.
 */
export interface SparkBoot {
  /** The SHA-256 of each machine's TPM endorsement certificate (DER), lowercase hex. */
  chips: readonly string[];
  /** PCR number (decimal string) to lowercase hex. */
  bootPcrs: Record<string, string>;
  /** Allowed log entries: path, digest, whether it was executed. */
  files: ReadonlyArray<readonly [path: string, digest: string, executed: boolean]>;
  /** Path patterns whose reads are excused. */
  dataPaths: readonly string[];
}

/** The record as JSON gives it; only `files` loses its tuple type there. */
const dgxSparkBoot: SparkBoot = { ...dgxSpark, files: dgxSpark.files as unknown as SparkBoot['files'] };

/** A published record, by the kind of sealed machine it is for. The kind is the proof type a worker claims. */
export type SealedBoot = { kind: 'sealed-spark'; reference: SparkBoot };

/** The records Antseed publishes. A checker takes those of its kind and adds its own configured ones. */
export const SEALED_BOOTS: readonly SealedBoot[] = [{ kind: 'sealed-spark', reference: dgxSparkBoot }];

/** The published references of sealed DGX Sparks. */
export const SEALED_SPARK_BOOTS: readonly SparkBoot[] = SEALED_BOOTS.filter((boot) => boot.kind === 'sealed-spark').map((boot) => boot.reference);
