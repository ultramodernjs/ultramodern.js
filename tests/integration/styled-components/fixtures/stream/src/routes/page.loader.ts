import { defer } from '@modern-js/runtime/router';

export default () => {
  const dataUrl = process.env['STYLED_COMPONENTS_TEST_DATA_URL'];
  const hasDataUrl = dataUrl !== undefined && dataUrl !== '';
  const details = hasDataUrl
    ? fetch(dataUrl).then(response => response.text())
    : Promise.resolve('Details loaded');

  return defer({ details });
};
