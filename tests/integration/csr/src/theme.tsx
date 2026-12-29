import { RuntimeContext, type RuntimePlugin } from '@modern-js/runtime';
import { createContext, type PropsWithChildren, useContext } from 'react';

export const ThemeContext = createContext<string | undefined>(undefined);

function ThemeProvider({ children }: PropsWithChildren) {
  const { theme } = useContext(RuntimeContext);
  return (
    <ThemeContext.Provider
      value={typeof theme === 'string' ? theme : undefined}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export const accountTheme: RuntimePlugin = {
  name: 'account-theme',
  setup(api) {
    api.onBeforeRender(async context => {
      const response = await fetch('/account-preferences.json');
      const { theme } = await response.json();
      context['theme'] = theme;
    });
    api.wrapRoot(App => props => (
      <ThemeProvider>
        <App {...props} />
      </ThemeProvider>
    ));
  },
};
