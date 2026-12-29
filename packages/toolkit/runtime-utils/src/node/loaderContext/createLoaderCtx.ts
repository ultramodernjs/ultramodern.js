export class LoaderContext<T = unknown> {
  public symbol: symbol;

  private defaultValue: T | undefined;

  constructor(defaultValue?: T) {
    this.defaultValue = defaultValue;
    this.symbol = Symbol('loaderContext');
  }

  getDefaultValue(): T {
    if (this.defaultValue === undefined || !Boolean(this.defaultValue)) {
      throw new Error("Can't get defaultValue before initialed");
    }

    return this.defaultValue;
  }
}

export function createLoaderContext<T = unknown>(defaultValue?: T) {
  return new LoaderContext(defaultValue);
}
