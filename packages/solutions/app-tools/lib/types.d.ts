/// <reference types="@rsbuild/core/types" />
/// <reference types="node" />
/// <reference types="react" />
/// <reference types="react-dom" />

declare namespace NodeJS {
  interface ProcessEnv {
    NODE_ENV: 'development' | 'production' | 'test';
    readonly ASSET_PREFIX: string;
    readonly MODERN_TARGET: 'browser' | 'node';
  }
}

declare module '*.svg' {
  import * as React from 'react';

  export const ReactComponent: React.FunctionComponent<
    React.SVGProps<SVGSVGElement>
  >;
}

declare module '*.svg?react' {
  const ReactComponent: React.FunctionComponent<React.SVGProps<SVGSVGElement>>;
  export default ReactComponent;
}

declare module '*.md' {
  const src: string;
  export default src;
}

declare module '*.hbs' {
  const src: string;
  export default src;
}

declare module '*.xml' {
  const src: string;
  export default src;
}
