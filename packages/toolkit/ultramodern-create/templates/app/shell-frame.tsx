import { useLocalizedLocation, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import type { ReactElement, ReactNode } from 'react';

interface ShellFrameProps {
  children: ReactNode;
  header: ReactElement;
  statusBadge: ReactElement;
}

export default function ShellFrame({ children, header, statusBadge }: ShellFrameProps) {
  const { language, t } = useModernI18n();
  const { alternates } = useLocalizedLocation();
  const navigate = useNavigate();

  return (
    <main className="shell:min-h-screen shell:bg-um-canvas shell:px-4 shell:py-5 shell:text-um-foreground shell:sm:px-6 shell:lg:px-12">
      <div className="shell:mx-auto shell:flex shell:min-h-20 shell:max-w-7xl shell:flex-col shell:items-start shell:gap-3 shell:bg-white/90 shell:px-4 shell:py-3 shell:shadow-xl shell:shadow-stone-900/10 shell:sm:px-6 shell:md:flex-row shell:md:flex-wrap shell:md:items-center shell:md:justify-between">
        {header}
        <div className="shell:flex shell:min-w-0 shell:flex-wrap shell:items-center shell:gap-2 shell:md:ml-auto">
          <label className="shell:sr-only" htmlFor="ultramodern-language">
            {t('shell.language.switcher')}
          </label>
          <select
            aria-label={t('shell.language.switcher')}
            className="shell:h-10 shell:w-10 shell:cursor-pointer shell:appearance-none shell:border-0 shell:bg-transparent shell:p-0 shell:text-center shell:text-3xl shell:font-black shell:leading-none shell:text-stone-950 shell:shadow-none shell:[appearance:none] shell:[text-align-last:center] shell:focus-visible:rounded-md shell:focus-visible:outline-3 shell:focus-visible:outline-offset-2 shell:focus-visible:outline-emerald-700/40 shell:[&::-ms-expand]:hidden shell:[&::picker-icon]:hidden shell:[&_option]:text-xl"
            id="ultramodern-language"
            name="language"
            onChange={event => {
              const target = alternates[event.currentTarget.value];
              if (target !== undefined) {
                void navigate({ to: target });
              }
            }}
            value={language}
          >
            <option aria-label={t('shell.language.en')} value="en">
              🇬🇧
            </option>
            <option aria-label={t('shell.language.cs')} value="cs">
              🇨🇿
            </option>
          </select>
          {statusBadge}
        </div>
      </div>
      {children}
    </main>
  );
}
