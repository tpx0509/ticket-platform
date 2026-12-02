import { describe, expect, it } from 'vitest';

import { chunkMarkdown, estimateTokens } from './chunking';

/**
 * 切块的用例都围绕「检索会不会因此变差」来写，而不是「输出是什么形状」。
 * 因为切块 bug 不报错：切坏了照样入库、照样返回 5 条结果，只是条条答非所问。
 */

/** 去掉标题路径前缀，只留正文，方便断言长度预算 */
function bodyOf(content: string): string {
  return content.replace(/^〔.*〕\n/, '');
}

describe('chunkMarkdown', () => {
  it('按标题分节，每块带完整标题路径', () => {
    const md = [
      '# 部署手册',
      '',
      '## 环境准备',
      '',
      '需要 Node 22 和 Docker。',
      '',
      '## 上线',
      '',
      '### 回滚',
      '',
      '先切流量再回滚镜像。',
    ].join('\n');

    const chunks = chunkMarkdown(md);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.heading).toBe('部署手册 / 环境准备');
    expect(chunks[0]?.content.startsWith('〔部署手册 / 环境准备〕')).toBe(true);
    // 三级标题要带上前两级，否则「回滚」这一段脱离上下文就没意义了
    expect(chunks[1]?.heading).toBe('部署手册 / 上线 / 回滚');
  });

  it('超长段落按句子切，单块不超预算', () => {
    const sentence = '这是一句用来测试切块边界的普通描述，长度大概三十个字左右。';
    const md = `# 长文\n\n${sentence.repeat(30)}`;

    const chunks = chunkMarkdown(md, { maxChars: 200, minChars: 50, overlapChars: 40 });
    expect(chunks.length).toBeGreaterThan(3);

    for (const chunk of chunks) {
      // 重叠部分会额外占一点，允许 overlapChars 的余量
      expect(bodyOf(chunk.content).length).toBeLessThanOrEqual(200 + 40);
    }

    // 相邻块必须有重叠：否则切在句子中间的部分两边都召不回来
    const firstBody = bodyOf(chunks[0]?.content ?? '');
    const secondBody = bodyOf(chunks[1]?.content ?? '');
    const lastSentence = firstBody.match(/[^。]*。$/)?.[0]?.trim() ?? '';
    expect(lastSentence.length).toBeGreaterThan(0);
    expect(secondBody.startsWith(lastSentence)).toBe(true);
  });

  it('代码块里的 # 不当标题，块内空行也不切', () => {
    const md = [
      '# 脚本',
      '',
      '```bash',
      '# 这是一行注释，不是标题',
      'echo one',
      '',
      'echo two',
      '```',
    ].join('\n');

    const chunks = chunkMarkdown(md);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.heading).toBe('脚本');
    expect(chunks[0]?.content).toContain('echo two');
    expect(chunks[0]?.content).toContain('# 这是一行注释');
  });

  it('没有标题的文档也能切，且不加空前缀', () => {
    const chunks = chunkMarkdown('就一段话，没有任何标题。');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.heading).toBe('');
    expect(chunks[0]?.content).toBe('就一段话，没有任何标题。');
  });

  it('过短的尾块并进上一块，不单独占一个检索位', () => {
    const md = [
      '# 手册',
      '',
      '第一段内容比较长，用来把第一块填满，避免它自己就是个短块。'.repeat(3),
      '',
      '尾巴。',
    ].join('\n');

    const chunks = chunkMarkdown(md, { maxChars: 300, minChars: 60, overlapChars: 30 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain('尾巴');
  });

  it('seq 从 0 连续递增（数据库有 (article_id, seq) 唯一约束）', () => {
    const md = `# T\n\n${'内容。'.repeat(200)}`;
    const chunks = chunkMarkdown(md, { maxChars: 120, minChars: 40, overlapChars: 20 });
    expect(chunks.map((chunk) => chunk.seq)).toEqual(chunks.map((_, index) => index));
  });
});

describe('estimateTokens', () => {
  it('中文按字计，英文按 4 字符计', () => {
    expect(estimateTokens('中文四个字')).toBe(5);
    expect(estimateTokens('abcdefgh')).toBe(2);
  });
});
