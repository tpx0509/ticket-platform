/**
 * 上游（OpenAI 兼容接口）的两个小工具：SSE 数据帧解析 + 错误体摘要。
 *
 * 单独放一个文件是有原因的：ai.service（单轮问答）和 ai.agent（多轮 loop）
 * 读的是同一个上游协议、也会撞上同一批错误体，两边各抄一份的下场是
 * 「改协议时忘改一处」——而流式解析的 bug 只在线上偶发，恰好是最难查的那类。
 *
 * readSseData 有三个容易写错的地方：
 *   1. 分块边界不保证落在行尾。一个 JSON 被切成两个 TCP 包是常态，
 *      必须保留半行（carry），不能每块都当完整行解析。
 *   2. SSE 用空行分隔事件，但 OpenAI 兼容实现一律是「一行 data 一个事件」，
 *      这里按行处理即可（注释行以 `:` 开头，直接丢）。
 *   3. TextDecoder 要 streaming 模式，否则一个汉字被切断会解出乱码。
 */
export async function* readSseData(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let carry = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });

      const lines = carry.split('\n');
      // 最后一段可能是半行，留到下一轮
      carry = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) continue;
        yield trimmed.slice(5).trim();
      }
    }

    // 流结束时残留的最后一行（正常不会触发，兜底）
    const tail = (carry + decoder.decode()).trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

/**
 * 上游错误体可能是 JSON 也可能是 HTML，取一段可读的文本就行。
 *
 * 别直接把 raw 截断扔给前端：DeepSeek 失败时返回的是
 * `{"error":{"message":"Insufficient Balance",...}}` 这种结构，
 * 原样截 200 字用户看到的是半个 JSON，日志里也不好检索。
 */
export function summarize(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message.slice(0, 200);
  } catch {
    /* 不是 JSON，走下面的截断 */
  }
  return raw.replace(/\s+/g, ' ').slice(0, 200);
}
