import ModernSandpack, {
  type ModernSandpackProps,
} from '@modern-js/sandpack-react';
import { NoSSR, useDark } from '@rspress/core/runtime';
import type { PropsWithChildren } from 'react';

import './index.css';

const Sandpack = (props: PropsWithChildren<ModernSandpackProps>) => {
  const dark = useDark();
  const { children: _children, ...otherProps } = props;
  return (
    <NoSSR>
      <ModernSandpack theme={dark ? 'dark' : 'light'} {...otherProps} />
    </NoSSR>
  );
};
export default Sandpack;
