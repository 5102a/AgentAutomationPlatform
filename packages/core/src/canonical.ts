/**
 * 确定性序列化与环境过滤的**唯一底座**（M7 Wave 1A）。
 *
 * 这两个能力此前在每个调用方各写一份（`src/local/*`、`src/orchestration/*`、
 * `src/plugins/*`、`src/postgres/*`、`src/rsi/*`），口径一旦漂移就会出现
 * 「同一份输入算出两个摘要」「同一份环境在一个入口剔除、在另一个入口泄漏」。
 * 本模块把它们上收到零依赖内核：`@aap/core` 只依赖 Node 运行时与纯 TS，
 * 因此任何层（存储、编排、网关、插件宿主）都能导入同一份实现。
 *
 * 本文件**不得**导入任何第三方包或仓库内其它模块（`check-harness.mjs` 静态门禁）。
 */

/**
 * 确定性 JSON 序列化：对象键按字典码点序稳定排序、跳过值为 `undefined` 的键、
 * 数组保持原顺序、递归处理嵌套结构，基础类型交给 `JSON.stringify`
 * （`undefined` / 函数等不可序列化值统一落成 `'null'`）。
 *
 * 语义与既有各处手写实现逐字节一致，因此历史摘要与相等比较不受迁移影响。
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries: string[] = [];
    // 默认排序与 `a < b ? -1 : a > b ? 1 : 0` 同为 UTF-16 码点序，这里写明显式比较，
    // 避免读者误以为依赖了语言相关的 locale 排序。
    for (const key of Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
      const item = record[key];
      if (item !== undefined) entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 敏感环境变量名判定。
 *
 * 覆盖此前各调用方既有规则（编码/评审子进程、RSI 代理、插件沙箱、工具命令）
 * 的并集，任何一个都不遗漏：
 * - 平台与基础设施前缀：`AAP_`（含 `AAP_DATABASE_URL` / `AAP_TEST_DATABASE_URL`）、
 *   `PG`（`PGPASSWORD` 等）、`DATABASE_URL`、`T3CODE_`、`GIT_`、`NODE_OPTIONS`；
 * - 模型服务商前缀：`ANTHROPIC_`、`OPENAI_`、`DEEPSEEK_`、`GEMINI_`、`MISTRAL_`；
 * - 通用密钥名：`API_KEY` 前缀与 `_KEY` / `_TOKEN` / `_SECRET` / `_PASSWORD` /
 *   `_PASSWD` / `_CREDENTIAL` / `_CREDENTIALS` / `_COOKIE` 后缀。
 */
export const SECRET_ENV_NAME_PATTERN =
  /^(?:AAP_|PG|DATABASE_URL|T3CODE_|GIT_|NODE_OPTIONS|ANTHROPIC_|OPENAI_|DEEPSEEK_|GEMINI_|MISTRAL_|API_KEY)/i;

/** 不能出现在名字开头、只能作为后缀出现的通用密钥段。 */
const SECRET_ENV_SUFFIX = /(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|_CREDENTIALS|_COOKIE)$/i;

/**
 * 变量名是否敏感（大小写不敏感）。非字符串或空串一律按「非敏感」处理：
 * 该判定的唯一用途是**剔除**，对无效名字返回 false 只会让它照常经过后续
 * 白名单判断，不会凭空放行任何真实凭据。
 */
export function isSensitiveEnvKey(key: string): boolean {
  if (typeof key !== 'string' || key === '') return false;
  return SECRET_ENV_NAME_PATTERN.test(key) || SECRET_ENV_SUFFIX.test(key);
}

/**
 * 剥离敏感变量，产出可直接传给子进程的 `Record<string, string>`。
 *
 * - `undefined` 值（Node 里表示「未设置」）直接丢弃，不会变成字符串 `'undefined'`；
 * - `extraAllow` 中的名字**即使命中敏感规则也保留**：用于传入方已经核实过的纯本机
 *   可执行文件路径（例如 `AAP_RSI_PYTHONW`、`AAP_CHROME`），密钥不在此列；
 * - 返回值是新对象，绝不修改入参（既可能是 `process.env`，也可能是注入的基线）。
 */
export function stripSensitiveEnv(
  env: NodeJS.ProcessEnv,
  extraAllow?: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    if (extraAllow?.has(name)) {
      result[name] = value;
      continue;
    }
    if (isSensitiveEnvKey(name)) continue;
    result[name] = value;
  }
  return result;
}
