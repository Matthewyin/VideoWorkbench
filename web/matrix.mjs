// 立项面板和服务端共用默认值，扫描旧片时不回填。
export function matrixDefaults(skill) {
  const scenic = skill === 'scenic-history-video';
  return {
    aspect: 'dual',
    wechatPhotos: scenic,
    wechatArticle: skill !== 'cooking-process-video',
    xhsTopic: true,
    xhsArchival: scenic,
    youtube: true,
  };
}

export const landscapeSafe = {
  topClear: [0, 36],
  header: [40, 96],
  leftTag: [56, 760],
  watermark: [1420, 44, 1864, 96],
  subject: [64, 108, 1856, 924],
  subtitle: [936, 1016],
  bottomClear: [1024, 1080],
  youtubeBadge: [1740, 980, 1920, 1080],
};
