import { BaseProvider, type BaseProviderConfig } from './base-provider.js';

/**
 * A {@link BaseProvider} that runs one more step at the end of `init()`, once its
 * token is ready: for example reading the upstream's own model metadata to fill
 * capabilities in place before the seller announces them.
 */
export class AfterInitProvider extends BaseProvider {
  constructor(
    config: BaseProviderConfig,
    private readonly afterInit?: () => Promise<void>,
  ) {
    super(config);
  }

  override async init(): Promise<void> {
    await super.init();
    await this.afterInit?.();
  }
}
