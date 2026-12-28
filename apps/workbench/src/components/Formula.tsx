import { mathClass } from 'circle-design/components/math';
import { useEffect, useMemo, useState } from 'react';
import type { Formula as Written } from '../../../../src/markdown_text';
import { t } from '../i18n';

type Reader = (typeof import('circle-design/tex'))['texToMathml'];
// The design library's reader of TeX is 170 KB, so it is loaded with the first formula.
let reader: Reader | undefined;
let loading: Promise<void> | undefined;

/** A formula as the design library draws it; as it was written, until the reader is there and where it cannot read it. */
export function Formula({ tex, display, source }: Written) {
  const [read, setRead] = useState<Reader | undefined>(() => reader);
  useEffect(() => {
    if (read) return;
    let shown = true;
    loading ??= import('circle-design/tex').then((module) => {
      reader = module.texToMathml;
    });
    void loading.then(
      () => {
        if (shown) setRead(() => reader);
      },
      () => {
        loading = undefined;
      },
    );
    return () => {
      shown = false;
    };
  }, [read]);
  const markup = useMemo(() => read?.(tex, { display }), [read, tex, display]);
  if (!markup)
    return (
      <span className={mathClass({ block: display, source: true })}>
        {source}
      </span>
    );
  return (
    <span
      className={mathClass({ block: display })}
      // One wider than the reply scrolls in its own box, with the keyboard too.
      {...(display
        ? { role: 'group', 'aria-label': t('formula'), tabIndex: 0 }
        : {})}
      // MathML that texToMathml() made, with every word of the formula escaped.
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}
