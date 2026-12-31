// A formula for the terminal, where nothing can be set above or below a line: TeX in the characters Unicode has, a fraction
// with a stroke and a root with its sign. What it does not know it does not guess at: the formula then stays as written.
import { scriptText } from './markdown_text.js';

const SIGNS: Record<string, string> = Object.fromEntries(
  (
    'alpha α beta β gamma γ delta δ epsilon ε varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ lambda λ mu μ nu ν ' +
    'xi ξ pi π varpi ϖ rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi φ varphi φ chi χ psi ψ omega ω Gamma Γ Delta Δ ' +
    'Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω times × cdot · div ÷ pm ± mp ∓ ast ∗ star ⋆ circ ∘ ' +
    'bullet • oplus ⊕ otimes ⊗ le ≤ leq ≤ ge ≥ geq ≥ ll ≪ gg ≫ ne ≠ neq ≠ approx ≈ equiv ≡ sim ∼ simeq ≃ cong ≅ propto ∝ ' +
    'infty ∞ partial ∂ nabla ∇ sum ∑ prod ∏ int ∫ oint ∮ to → rightarrow → leftarrow ← gets ← leftrightarrow ↔ uparrow ↑ ' +
    'downarrow ↓ Rightarrow ⇒ Leftarrow ⇐ Leftrightarrow ⇔ implies ⇒ iff ⇔ mapsto ↦ longrightarrow ⟶ in ∈ notin ∉ ni ∋ ' +
    'subset ⊂ subseteq ⊆ supset ⊃ supseteq ⊇ cup ∪ cap ∩ setminus ∖ emptyset ∅ varnothing ∅ forall ∀ exists ∃ nexists ∄ ' +
    'neg ¬ lnot ¬ land ∧ wedge ∧ lor ∨ vee ∨ top ⊤ bot ⊥ perp ⊥ vdash ⊢ models ⊨ therefore ∴ because ∵ ldots … dots … ' +
    'cdots ⋯ vdots ⋮ langle ⟨ rangle ⟩ lfloor ⌊ rfloor ⌋ lceil ⌈ rceil ⌉ lbrace { rbrace } mid | vert | lvert | rvert | ' +
    'parallel ∥ Vert ‖ lVert ‖ rVert ‖ angle ∠ triangle △ prime ′ hbar ℏ ell ℓ Re ℜ Im ℑ aleph ℵ degree ° checkmark ✓'
  )
    .split(' ')
    .reduce<[string, string][]>((pairs, word, at, all) => {
      if (at % 2 === 0) pairs.push([word, all[at + 1]!]);
      return pairs;
    }, []),
);
// Signs that stand between two things, with a space on either side of them.
const SPACED = new Set(
  Array.from('×÷±∓≤≥≪≫≠≈≡∼≃≅∝→←↔⇒⇐⇔↦⟶∈∉∋⊂⊆⊃⊇∪∩∖∧∨⊢⊨=<>+⊕⊗'),
);
const WORDS = new Set(
  'log ln lg exp sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh lim limsup liminf max min sup inf arg det dim ker gcd deg Pr'.split(
    ' ',
  ),
);
// Commands that only set a style, a size or a space.
const PLAIN = new Set(
  'left right big Big bigg Bigg bigl bigr Bigl Bigr displaystyle textstyle scriptstyle limits nolimits nonumber'.split(
    ' ',
  ),
);
const TEXT = new Set(
  'text textbf textit textrm texttt mathrm mathbf mathit mathsf mathtt mathcal mathscr mathfrak boldsymbol bm mbox operatorname'.split(
    ' ',
  ),
);
const DOUBLE: Record<string, string> = {
  C: 'ℂ',
  E: '𝔼',
  N: 'ℕ',
  P: 'ℙ',
  Q: 'ℚ',
  R: 'ℝ',
  Z: 'ℤ',
};
const ACCENTS: Record<string, string> = {
  hat: '\u0302',
  widehat: '\u0302',
  bar: '\u0304',
  overline: '\u0304',
  tilde: '\u0303',
  widetilde: '\u0303',
  vec: '\u20D7',
  dot: '\u0307',
  ddot: '\u0308',
};
class Unknown extends Error {}

/** In brackets, unless it is one thing: a number, a name, a root or what has brackets already. */
const group = (text: string): string =>
  /^(?:\p{N}[\p{N}.]*|[\p{L}\p{M}]+|\([^()]*\)|√[\p{L}\p{N}])[′⁰¹²³⁴-⁹ⁿ₀-₉]*$/u.test(
    text,
  )
    ? text
    : `(${text})`;
// Characters that touch a fraction without whitespace and make it ambiguous without brackets.
const TOUCH = /[\p{L}\p{M}\p{N}⁰¹²³⁴-⁹⁺⁻⁼⁽⁾₀-₉₊₋₌₍₎′]/u;

class Reader {
  private at = 0;
  private lastAtom: 'frac' | 'sqrt' | '' = '';
  private lastCommand: 'frac' | 'sqrt' | '' = '';
  constructor(private readonly tex: string) {}

  private spaces(): void {
    while (/\s/.test(this.tex[this.at] ?? '')) this.at++;
  }

  /** What a command or a raised sign applies to: a group in braces, a command or one character. */
  private argument(): string {
    this.spaces();
    const char = this.tex[this.at];
    if (char === undefined) throw new Unknown();
    if (char === '{') {
      this.at++;
      return this.until('}');
    }
    if (char === '\\') return this.command();
    const point = String.fromCodePoint(this.tex.codePointAt(this.at)!);
    this.at += point.length;
    return point;
  }

  /** The words of \text{…}, whose spaces count. */
  private words(): string {
    this.spaces();
    if (this.tex[this.at] !== '{') return this.argument();
    const end = this.tex.indexOf('}', this.at);
    const words = this.tex.slice(this.at + 1, end);
    if (end < 0 || /[\\{$]/.test(words)) {
      this.at++;
      return this.until('}');
    }
    this.at = end + 1;
    return words;
  }

  private command(): string {
    this.lastCommand = '';
    const name = /^\\([A-Za-z]+|.|$)/su.exec(this.tex.slice(this.at))![1]!;
    this.at += name.length + 1;
    if (/^[A-Za-z]/.test(name)) {
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        const over = this.argument();
        const result = `${group(over)}/${group(this.argument())}`;
        this.lastCommand = 'frac';
        return result;
      }
      if (name === 'sqrt') {
        this.spaces();
        let degree = '';
        if (this.tex[this.at] === '[') {
          this.at++;
          degree = scriptText(this.until(']'), true);
          if (degree.startsWith('^')) throw new Unknown();
        }
        const result = `${degree}√${group(this.argument())}`;
        this.lastCommand = 'sqrt';
        return result;
      }
      if (name === 'binom') return `C(${this.argument()}, ${this.argument()})`;
      if (name === 'mathbb') {
        const letters = this.argument();
        return Array.from(letters, (char) => DOUBLE[char] ?? char).join('');
      }
      if (TEXT.has(name)) return this.words();
      if (name in ACCENTS) {
        const under = this.argument();
        if (Array.from(under).length !== 1) throw new Unknown();
        return under + ACCENTS[name]!;
      }
      if (WORDS.has(name)) return ` ${name} `;
      if (name === 'quad' || name === 'qquad') return '  ';
      if (PLAIN.has(name)) return '';
      const sign = SIGNS[name];
      if (sign === undefined) throw new Unknown();
      return SPACED.has(sign) ? ` ${sign} ` : sign;
    }
    if (name === '\\') return '\n';
    if (name === '!') return '';
    if (/[,;: ]/.test(name)) return ' ';
    if (/[{}%$#&_]/.test(name)) return name;
    if (name === '|') return '‖';
    throw new Unknown();
  }

  until(close: string): string {
    let out = '';
    let lastKind: 'frac' | 'sqrt' | '' = '';
    let lastStart = 0;
    let lastEnd = 0;
    let lastWasFrac = false;
    let onlyAtom: 'frac' | 'sqrt' | '' | null = null;
    const wrapLast = () => {
      out =
        out.slice(0, lastStart) +
        '(' +
        out.slice(lastStart, lastEnd) +
        ')' +
        out.slice(lastEnd);
      lastKind = '';
      lastEnd += 2;
    };
    const append = (chunk: string, kind: 'frac' | 'sqrt' | '' = '') => {
      if (!chunk) return;
      const beforeChar = out.at(-1) ?? '';
      if (kind === 'frac') {
        const touchBefore = lastWasFrac || TOUCH.test(beforeChar);
        if (lastKind === 'frac' && lastEnd === out.length) wrapLast();
        const text = touchBefore ? `(${chunk})` : chunk;
        lastStart = out.length;
        out += text;
        lastEnd = out.length;
        lastKind = touchBefore ? '' : 'frac';
        lastWasFrac = true;
        onlyAtom = onlyAtom === null && !touchBefore ? 'frac' : '';
        return;
      }
      if (
        lastKind === 'frac' &&
        lastEnd === out.length &&
        TOUCH.test(chunk[0]!)
      )
        wrapLast();
      lastStart = out.length;
      out += chunk;
      lastEnd = out.length;
      lastKind = kind;
      lastWasFrac = false;
      onlyAtom = onlyAtom === null && kind ? kind : '';
    };
    while (this.at < this.tex.length) {
      const char = this.tex[this.at]!;
      if (char === close) {
        this.at++;
        const result = this.tidy(out);
        this.lastAtom =
          onlyAtom &&
          !/\S/.test(out.slice(0, lastStart)) &&
          !/\S/.test(out.slice(lastEnd))
            ? onlyAtom
            : '';
        return result;
      }
      if (char === '\\') {
        this.lastCommand = '';
        const chunk = this.command();
        append(chunk, this.lastCommand);
      } else if (char === '{') {
        this.at++;
        this.lastAtom = '';
        const chunk = this.until('}');
        append(chunk, this.lastAtom);
      } else if (char === '}') throw new Unknown();
      else if (char === '^' || char === '_') {
        this.at++;
        const script = scriptText(this.argument().trim(), char === '^');
        if (lastKind && !/\S/.test(out.slice(lastEnd))) {
          out = out.slice(0, lastEnd);
          wrapLast();
        } else {
          out = out.trimEnd();
        }
        out += script;
        lastKind = '';
        lastWasFrac = false;
        onlyAtom = '';
      } else if (char === "'") {
        this.at++;
        append('′');
      } else if (char === '&' || char === '~' || /\s/.test(char)) {
        this.at++;
        out += ' ';
        lastWasFrac = false;
      } else {
        const point = String.fromCodePoint(this.tex.codePointAt(this.at)!);
        this.at += point.length;
        append(SPACED.has(point) ? ` ${point} ` : point);
      }
    }
    if (close) throw new Unknown();
    this.lastAtom = '';
    return this.tidy(out);
  }

  private tidy(text: string): string {
    return text
      .split('\n')
      .map((line) =>
        line
          .replace(/ {3,}/g, '  ')
          .replace(/(\S) {2}(?=\S)/g, '$1 ')
          .replace(/([([⟨⌊⌈]) +/g, '$1')
          .replace(/ +([)\],;⟩⌋⌉])/g, '$1')
          .trim(),
      )
      .join('\n');
  }
}

/** The formula as text, one line for each line it has, or undefined when part of it has no such form. */
export function texToText(tex: string): string | undefined {
  try {
    return new Reader(tex).until('') || undefined;
  } catch (error) {
    if (error instanceof Unknown) return undefined;
    throw error;
  }
}
