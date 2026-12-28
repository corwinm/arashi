declare module "bun:ffi" {
  export const FFIType: {
    readonly i32: "i32";
    readonly u32: "u32";
    readonly i64: "i64";
    readonly u64: "u64";
    readonly ptr: "ptr";
    readonly pointer: "pointer";
    readonly bool: "bool";
    readonly void: "void";
  };

  export type FFISymbolDef = {
    args: readonly string[];
    returns: string;
  };

  export type FFIPointer = number | bigint;

  export interface FFIDynamicLibrary<TSymbols extends Record<string, FFISymbolDef>> {
    symbols: {
      [K in keyof TSymbols]: (...args: readonly unknown[]) => unknown;
    };
    close(): void;
  }

  export function dlopen<TSymbols extends Record<string, FFISymbolDef>>(
    path: string,
    symbols: TSymbols,
  ): FFIDynamicLibrary<TSymbols>;

  export function ptr(buffer: ArrayBufferView | ArrayBuffer): FFIPointer;

  export const read: {
    i32(pointer: FFIPointer, offset?: number): number;
    u32(pointer: FFIPointer, offset?: number): number;
    u64(pointer: FFIPointer, offset?: number): bigint;
  };
}
