import { ServerStyleSheet } from 'styled-components';

export class StreamStyledExtender {
  private sheet: ServerStyleSheet | null = null;
  private rootElement: React.ReactElement | null = null;
  private forceStream2String = false;

  init(params: {
    rootElement: React.ReactElement;
    forceStream2String: boolean;
  }) {
    this.sheet = new ServerStyleSheet();
    this.rootElement = this.sheet.collectStyles(params.rootElement);
    this.forceStream2String = params.forceStream2String;
  }

  modifyRootElement(rootElement: React.ReactElement) {
    return this.rootElement || rootElement;
  }

  getStyleTags() {
    return this.forceStream2String && this.sheet !== null
      ? this.sheet.getStyleTags()
      : '';
  }

  processStream(stream: NodeJS.ReadWriteStream) {
    return this.sheet !== null
      ? this.sheet.interleaveWithNodeStream(stream)
      : stream;
  }
}
