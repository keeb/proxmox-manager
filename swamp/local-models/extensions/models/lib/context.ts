// The slice of swamp's method context these models use (see the extension
// typing guide: type only the fields you touch).

export interface Logger {
  debug(message: string, props?: Record<string, unknown>): void;
  info(message: string, props?: Record<string, unknown>): void;
  warning(message: string, props?: Record<string, unknown>): void;
}

export interface DataHandle {
  name: string;
}

export interface MethodResult {
  dataHandles: DataHandle[];
}

export interface MethodContext<G> {
  globalArgs: G;
  repoDir: string;
  logger: Logger;
  writeResource(
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<DataHandle>;
  /** Latest data this definition wrote under `name`, or null. */
  readResource(name: string): Promise<Record<string, unknown> | null>;
}
