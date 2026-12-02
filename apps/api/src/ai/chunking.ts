/**
 * Markdown 切块。
 *
 * 为什么切块这件事值得单独一个文件、还带测试：
 * 切块质量直接决定检索质量，而它的 bug 全都**不报错**。切坏了，
 * 检索照样返回 5 条结果，只是每条都答非所问 —— 最后表现成「模型胡说」，
 * 于是所有人跑去调 prompt，真正的原因在切块。所以这里的规则要写死、可验证。
 *
 * 三条规则：
 *   1. **按结构切，不按字数硬切**。优先在标题、段落之间下刀，切点落在
 *      「这段在讲什么」的边界上；按字数切会把一句话劈成两半，两半都召不回来。
 *   2. **超长段落按句子切**。一整段 2000 字的部分（代码块、长列表）必须先
 *      拆成句子，再装箱；单个句子仍然超长（比如没有标点的长串）才硬切。
 *   3. **相邻块重叠**。切点经常正好落在一句话中间，重叠 80 字让两侧都保留
 *      完整语义。重叠不是冗余，是召回率的保险。
 *
 * 每个块都带上标题路径（「文档 > 二级 > 三级」）前缀，理由有两个：
 *   - 同一段文字在「安装」和「卸载」两个章节里含义完全不同，前缀给了模型上下文；
 *   - 向量化时把这个前缀一起编码，检索「怎么卸载」才不会命中安装章节。
 */

export interface ChunkOptions {
  /** 单块正文预算（字符，不是 token）。中文按字算，500 字约 400–600 token */
  maxChars: number;
  /** 小于这个长度的尾块并进上一块，避免出现「半句话」的孤立块 */
  minChars: number;
  /** 相邻块的重叠长度 */
  overlapChars: number;
}

const DEFAULTS: ChunkOptions = {
  maxChars: 500,
  minChars: 120,
  overlapChars: 80,
};

export interface TextChunk {
  seq: number;
  /** 标题路径，空字符串表示文档开头、没有任何标题 */
  heading: string;
  /** 实际存库、送去 embedding 的文本（含标题路径前缀） */
  content: string;
  /** 估算的 token 数，只用于统计和挑模型，不参与计费 */
  tokenCount: number;
}

/** 内部用的最小切片单位 */
interface Atom {
  text: string;
  /** 是否是段落开头：是则与上一段之间插空行 */
  breakBefore: boolean;
}

/**
 * 把一篇 Markdown 切成若干块。
 *
 * 返回值 seq 从 0 连续递增，同一篇文章内唯一（数据库有 (article_id, seq) 唯一约束）。
 */
export function chunkMarkdown(markdown: string, options: Partial<ChunkOptions> = {}): TextChunk[] {
  const opt = { ...DEFAULTS, ...options };
  const sections = splitSections(stripFrontmatter(markdown));

  const chunks: TextChunk[] = [];
  for (const section of sections) {
    const atoms: Atom[] = [];
    for (const block of section.blocks) {
      atoms.push(...atomsOfBlock(block, opt.maxChars));
    }
    if (atoms.length === 0) continue;

    for (const text of packAtoms(atoms, opt)) {
      // 标题路径做前缀：既给模型上下文，也让向量带上章节语义。
      // 用〔〕而不是 markdown 的 #，避免检索结果里看起来像又一层结构。
      const content = section.heading ? `〔${section.heading}〕\n${text}` : text;
      chunks.push({
        seq: chunks.length,
        heading: section.heading,
        content,
        tokenCount: estimateTokens(content),
      });
    }
  }

  return chunks;
}

interface Section {
  heading: string;
  blocks: string[];
}

/**
 * 按标题切章节，章节内按空行切段落。
 *
 * 代码块要特殊对待：里面的空行不是段落分隔，``` 里的内容也不能被标题
 * 正则误伤（Python 注释以 # 开头，会被当成一级标题）。所以维护一个
 * inFence 状态，围栏内一律当正文。
 */
function splitSections(markdown: string): Section[] {
  const lines = markdown.split('\n');
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];

  let current: Section = { heading: '', blocks: [] };
  let block: string[] = [];
  let inFence = false;

  const flushBlock = (): void => {
    const text = block.join('\n').trim();
    if (text) current.blocks.push(text);
    block = [];
  };

  const flushSection = (): void => {
    flushBlock();
    if (current.blocks.length > 0 || current.heading) sections.push(current);
    current = { heading: stack.map((item) => item.text).join(' / '), blocks: [] };
  };

  for (const line of lines) {
    // 围栏切换。允许 ``` 或 ~~~，也允许带语言标识
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      block.push(line);
      continue;
    }

    if (!inFence) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        flushSection();
        const level = heading[1]?.length ?? 1;
        // 同级或更高级的标题出栈：`## A` 之后的 `## B` 不再是 A 的子节
        while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) stack.pop();
        stack.push({ level, text: heading[2]?.trim() ?? '' });
        current.heading = stack.map((item) => item.text).join(' / ');
        continue;
      }

      if (line.trim() === '') {
        flushBlock();
        continue;
      }
    }

    block.push(line);
  }

  flushSection();
  return sections.filter((section) => section.blocks.length > 0);
}

/** 一段（可能超长）正文 → 若干原子片，原子片长度不超过 maxChars */
function atomsOfBlock(block: string, maxChars: number): Atom[] {
  if (block.length <= maxChars) return [{ text: block, breakBefore: true }];

  // 按句末标点切，保留标点本身。中文句号/问号/叹号/分号 + 英文对应 + 换行。
  // 没有标点的长串（URL、代码、无空格中文）会整段返回，下面再硬切。
  const sentences = block.match(/[^\n。！？；!?;]+[。！？；!?;]*/g) ?? [block];
  const atoms: Atom[] = [];

  sentences.forEach((raw, index) => {
    const text = raw.trim();
    if (!text) return;

    if (text.length <= maxChars) {
      atoms.push({ text, breakBefore: index === 0 });
      return;
    }

    // 单个句子仍然超长：只能硬切。切点处没有语义，靠重叠弥补。
    for (let start = 0; start < text.length; start += maxChars) {
      atoms.push({ text: text.slice(start, start + maxChars), breakBefore: start === 0 });
    }
  });

  return atoms;
}

/** 把原子片装箱成块，块之间留 overlapChars 的重叠 */
function packAtoms(atoms: Atom[], opt: ChunkOptions): string[] {
  const chunks: string[] = [];
  let buffer = '';

  for (const atom of atoms) {
    const glue = buffer ? (atom.breakBefore ? '\n\n' : '') : '';

    if (buffer && buffer.length + glue.length + atom.text.length > opt.maxChars) {
      chunks.push(buffer);

      const tail = overlapTail(buffer, opt.overlapChars);
      // 重叠 + 新内容超过预算就不要重叠了：宁可丢一点上下文，也别让块无限膨胀
      buffer =
        tail && tail.length + atom.text.length <= opt.maxChars
          ? `${tail}${atom.breakBefore ? '\n\n' : ''}${atom.text}`
          : atom.text;
    } else {
      buffer += glue + atom.text;
    }
  }

  if (buffer) chunks.push(buffer);

  // 尾块太短（比如原文最后一个孤立的小标题下的半句话）并进上一块，
  // 否则它会以一个几乎没信息量的向量占一个检索位。
  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1] ?? '';
    if (last.length < opt.minChars) {
      chunks.pop();
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1] ?? ''}\n\n${last}`;
    }
  }

  return chunks;
}

/**
 * 取尾部重叠片段，尽量从一个句子开头起算。
 *
 * 直接 slice(-80) 可能从半个词、半个句子开始，读起来像乱码；往前找到最近的
 * 句末标点再截，重叠部分才有语义。找不到就老实按字数截。
 */
function overlapTail(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length <= overlapChars) return '';
  const raw = text.slice(-overlapChars);
  const boundary = raw.search(/[。！？；!?;\n]/);
  if (boundary >= 0 && boundary + 1 < raw.length) {
    return raw.slice(boundary + 1).trim();
  }
  return raw.trim();
}

/** 去掉 YAML frontmatter（--- 开头的前几行元数据），否则会被当成正文灌进去 */
function stripFrontmatter(markdown: string): string {
  const text = markdown.replace(/\r\n?/g, '\n');
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return text;
  return text.slice(end + 4).replace(/^\n+/, '');
}

/**
 * 粗略估算 token 数。
 *
 * 中文按 1 字 ≈ 1 token，其他字符按 4 字符 ≈ 1 token。这是给运营看量级的，
 * 不要拿它算钱 —— 计费一律用上游返回的 usage。
 */
export function estimateTokens(text: string): number {
  const cjk = text.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g)?.length ?? 0;
  const rest = text.length - cjk;
  return Math.ceil(cjk + rest / 4);
}
