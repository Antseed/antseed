# @antseed/sealed-boots

Boot records of sealed machines that Antseed publishes. Each says which kind of machine it is for; today the only kind is a sealed DGX Spark (`sealed-spark`). The CLI buyer and the colony pool plugin trust these beside the records their operator configures. A record accepts only the TPM chips it names.

```ts
import { SEALED_SPARK_BOOTS } from '@antseed/sealed-boots';
```

An `@antseed/node` SDK buyer passes them itself, as `colonyPoolSealedSparks`.

A record is added in `src/boots` only from a sealed boot of [spark-seal](https://github.com/Antseed/spark-seal) on a machine whose TPM chip was checked to be a Spark's, in a reviewed change: never a value taken from a pool or a worker, and never made up.
