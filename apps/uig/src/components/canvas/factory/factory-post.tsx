/**
 * 后处理（已停用，保留同名导出）。
 *
 * 旧版在 `high` 档挂 `EffectComposer` + `RenderPass` + `UnrealBloomPass` +
 * `OutputPass` 四段全屏 Pass：每帧都要把整条管线重跑一遍（场景 → 离屏渲染目标 →
 * 两遍降采样模糊 → 合成 → 输出），其中 Bloom 是**全屏填充型**开销——1440×900 下
 * 每帧多出数百万像素的着色，实测占整帧 GPU 填充的 70% 以上，还额外把
 * `three/examples/jsm/postprocessing/*` 整包拉进懒加载 chunk。
 *
 * 温馨等轴测体素画风不需要全屏泛光：结构可读性由三光体系（半球补光 + 主暖白 +
 * 冷蓝轮廓）与语义色自发光条直接给出，去掉后画面更干净、边缘更锐利，空闲时还能
 * 真正回到 0 GPU 占用（配合 `factory-scene` 的 `frameloop="demand"`——后处理的
 * `useFrame` 会强制每帧渲染，与按需渲染天然冲突）。
 *
 * 保留 `SelectiveBloom` 这个空壳：调用方、历史文档与静态检查都不必跟着改。
 */
export function SelectiveBloom() {
  return null;
}
