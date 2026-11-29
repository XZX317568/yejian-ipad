//! Projected volumes use the same vertices for painting and hit testing.
use crate::motion;
use egui::{
    epaint::{Mesh, Vertex},
    *,
};

#[derive(Clone, Copy, Debug)]
pub struct Plane {
    pub origin: Pos2,
    pub horizontal: Vec2,
    pub vertical: Vec2,
    /// 双线性扭曲项：P(u,v) = origin + horizontal·u + vertical·v + skew·u·v。
    /// 透视缩放的封面/书脊不是仿射平行四边形：四条边各自线性插值时，
    /// 右下角相对平行四边形的偏移就是 skew。仿射面的 skew = (0,0)。
    pub skew: Vec2,
}
impl Plane {
    pub fn point(self, u: f32, v: f32) -> Pos2 {
        self.origin + self.horizontal * u + self.vertical * v + self.skew * (u * v)
    }
    /// 四角（00, 10, 11, 01）构造双线性面：逆推 origin/轴/skew，
    /// point 逐角精确通过原四边形顶点。
    pub fn from_corners(c00: Pos2, c10: Pos2, c11: Pos2, c01: Pos2) -> Self {
        let horizontal = c10 - c00;
        let vertical = c01 - c00;
        Self {
            origin: c00,
            horizontal,
            vertical,
            skew: c11 - c00 - horizontal - vertical,
        }
    }
    pub fn rect(rect: Rect) -> Self {
        Self {
            origin: rect.min,
            horizontal: vec2(rect.width(), 0.),
            vertical: vec2(0., rect.height()),
            skew: Vec2::ZERO,
        }
    }
    /// 平面整体平移：双线性结构不变，只有基点移动。
    pub fn translate(self, d: Vec2) -> Self {
        Self {
            origin: self.origin + d,
            ..self
        }
    }
    pub fn sub(self, left: f32, top: f32, width: f32, height: f32) -> Self {
        // 双线性面片上的子矩形仍是双线性面片：基点 point(left, top)，
        // 轴向缩进里带着交叉项的常驻贡献，skew 按两边长等比缩小。
        Self {
            origin: self.point(left, top),
            horizontal: (self.horizontal + self.skew * top) * width,
            vertical: (self.vertical + self.skew * left) * height,
            skew: self.skew * (width * height),
        }
    }
    pub fn bounds(self) -> Rect {
        Rect::from_points(&[
            self.origin,
            self.point(1., 0.),
            self.point(1., 1.),
            self.point(0., 1.),
        ])
    }
    pub fn contains(self, p: Pos2) -> bool {
        // 凸四边形命中：skew≠0 的面是双线性曲面，u/v 线性反解只在
        // skew=0 时成立；改用四条边的同侧叉积判定。
        if self.skew.length_sq() > 0.0001 {
            let corners = [
                self.origin,
                self.point(1., 0.),
                self.point(1., 1.),
                self.point(0., 1.),
            ];
            // 凸性前置：四个顶点的连续转向必须同号且每条边非退化。
            // 凹面/折叠面的"点同边"测试会误报命中（例如把右下角折进
            // 内部的四边形，四条点边叉积可全同号），先证伪形状再测点。
            let mut turn = 0f32;
            for i in 0..4 {
                let a = corners[i];
                let b = corners[(i + 1) % 4];
                let c = corners[(i + 2) % 4];
                let ab = b - a;
                let bc = c - b;
                if ab.length() < 0.01 || bc.length() < 0.01 {
                    return false;
                }
                let cross = ab.x * bc.y - ab.y * bc.x;
                if cross.abs() < 0.001 {
                    continue;
                }
                if turn == 0. {
                    turn = cross.signum();
                } else if cross.signum() != turn {
                    return false;
                }
            }
            if turn == 0. {
                return false;
            }
            // 退化面（投影后近零面积/自交）不可命中。
            let span = {
                let a = corners[1] - corners[0];
                let b = corners[3] - corners[0];
                (a.x * b.y - a.y * b.x).abs()
            };
            if span <= 4. {
                return false;
            }
            let mut sign = 0f32;
            for i in 0..4 {
                let a = corners[i];
                let b = corners[(i + 1) % 4];
                let edge = b - a;
                let cross = edge.x * (p.y - a.y) - edge.y * (p.x - a.x);
                if cross.abs() < 0.001 {
                    continue;
                }
                if sign == 0. {
                    sign = cross.signum();
                } else if cross.signum() != sign {
                    return false;
                }
            }
            return sign != 0.;
        }
        let d = p - self.origin;
        let determinant = self.horizontal.x * self.vertical.y - self.horizontal.y * self.vertical.x;
        // 退化面（投影后近零面积的薄片，det<4pt² 即不足 2×2pt 的可点
        // 目标）不可命中——与 skew 路径的 span 检查同一门槛。
        if determinant.abs() < 4. {
            return false;
        }
        let u = (d.x * self.vertical.y - d.y * self.vertical.x) / determinant;
        let v = (self.horizontal.x * d.y - self.horizontal.y * d.x) / determinant;
        (0. ..=1.).contains(&u) && (0. ..=1.).contains(&v)
    }
}

#[derive(Clone)]
pub struct Volume {
    pub lane: i32,
    pub index: usize,
    pub front: Plane,
    pub face: Plane,
    pub cover: Plane,
    pub cap: [Pos2; 4],
    pub thickness: f32,
    pub height: f32,
    /// 封面未投影的真实尺寸（points）：cover_uv 裁切、mip 选取与飞行首帧
    /// 纸张网格都按它算，不再从投影后宽度按固定斜率反推。
    pub face_size: Vec2,
    /// 有效比例 = 全局 shelf 比例 × 按槽位缩放，文字与装饰都按它排版。
    scale: f32,
    ink: f32,
    opacity: f32,
    /// 屏幕边缘柔边渐隐系数（0..=1），在 paint 层乘到 opacity 上。
    /// 与 opacity 分开存：contains()/环绕交叉淡入淡出都只看 opacity。
    /// 只作用于非焦点、非飞行书：焦点槽位与 detail/fly 形态固定为 1。
    fade: f32,
    lift: f32,
    pub distance: f32,
}
impl Volume {
    pub fn bounds(&self) -> Rect {
        self.front
            .bounds()
            .union(self.face.bounds())
            .union(Rect::from_points(&self.cap))
    }
    pub fn lift(&self) -> f32 {
        self.lift
    }
    pub fn contains(&self, pos: Pos2) -> bool {
        if self.opacity < 0.1 {
            return false;
        }
        self.front.contains(pos)
            || self.face.contains(pos)
            || Plane {
                origin: self.cap[0],
                horizontal: self.cap[1] - self.cap[0],
                vertical: self.cap[3] - self.cap[0],
                skew: Vec2::ZERO,
            }
            .contains(pos)
    }
}

/// S1-R3 详情页立体封面统一为书架同款单点透视（yaw = 0.24·morph）。
/// `card` 是飞行落位 rect（detail_cover_rect）：morph 0 时封面裁后
/// cover 与 face 都是 axis-aligned、铰链线钉在 card 右缘/底边——
/// 飞行 mesh 的落点平面就是 detail_volume(card, 0).cover，落位帧与
/// 斜扫首态逐像素同构，不再有 .66 斜轴测与透视两套角度/裁切打架。
/// morph 升起后书体以铰链线为轴向左侧鼓出书脊与页口（真实厚度
/// D=.145·W 与书架同源），裁切比例恒为书架的 .03/.02/.94/.96 不随
/// morph 变化——重叠期副本与 mesh 采样同一处封面像素。
pub fn detail_volume(card: Rect, morph: f32) -> Volume {
    let morph = morph.clamp(0., 1.);
    // face 全幅直接按投影构造：铰链线（face 左缘）恒钉 card 左缘/底边，
    // morph 0 时 crop(=face.sub) 四角即 card 四角——飞行 mesh 的落点
    // 平面 detail_volume(card,0).cover 与斜扫首态逐像素同构。cover 用
    // 真实 sub() 派生，不再逆解（逆解放大 skew 项，装订棱与纸张错位）。
    let crop_w = card.width();
    let crop_h = card.height();
    let cover_w = crop_w / 0.94;
    let cover_h = crop_h / 0.96;
    let yaw = 0.24 * morph;
    let depth = 0.145 * cover_w * morph;
    let focal = 3. * crop_h;
    let (sin_y, cos_y) = yaw.sin_cos();
    // 垂直同构：crop 顶/底缘是 face v=.02/.98，铰链底角要向下让出
    // .02·H 才能把 crop 四角钉在 card 四角。
    let near_bot = card.bottom() + cover_h * 0.02;
    let near_top = near_bot - cover_h;
    let eye_y = near_bot - crop_h * 0.46;
    let lift_to = |z: f32, y: f32| eye_y + (y - eye_y) * (focal / (focal + z));
    let z_fore = cover_w * sin_y;
    let z_back = 1.15 * depth * cos_y;
    let vis_spine = depth * sin_y;
    // 钉线修正在材质空间：crop 铰链侧竖边是 face u=.03（sub 缩进），
    // 所以 face 铰链线要向左让出 .03·投影宽，crop 角点才落在 card 角点。
    let hinge_x = card.left() - cover_w * cos_y * 0.03;
    let spine_back_x = hinge_x - vis_spine;
    let fore_x = hinge_x + cover_w * cos_y;
    let far_top = lift_to(z_fore, near_top);
    let far_bot = lift_to(z_fore, near_bot);
    let back_top = lift_to(z_back, near_top);
    let back_bot = lift_to(z_back, near_bot);
    let front = Plane::from_corners(
        pos2(spine_back_x, back_top),
        pos2(hinge_x, near_top),
        pos2(hinge_x, near_bot),
        pos2(spine_back_x, back_bot),
    );
    let face = Plane::from_corners(
        pos2(hinge_x, near_top),
        pos2(fore_x, far_top),
        pos2(fore_x, far_bot),
        pos2(hinge_x, near_bot),
    );
    // cap 顶口跟着 face 真实顶缘走（铰链顶角→封面远顶角），书脊侧
    // 向后页深收拢——不压印刷面：front/face 在 cap 之后绘制，装帧
    // 关系与书架一致。
    Volume {
        lane: 0,
        index: 0,
        front,
        face,
        // 与书架完全相同的封面框内边距——首态裁切即飞行落点裁切。
        cover: face.sub(0.03, 0.02, 0.94, 0.96),
        cap: [
            pos2(spine_back_x, back_top),
            pos2(hinge_x, near_top),
            pos2(fore_x, far_top),
            pos2(spine_back_x, back_top) + (pos2(fore_x, far_top) - pos2(hinge_x, near_top)),
        ],
        thickness: vis_spine,
        height: cover_h,
        face_size: vec2(crop_w, crop_h),
        scale: (cover_w * 0.04 / 14. / 0.62).max(0.5),
        ink: 1.,
        opacity: 1.,
        fade: 1.,
        lift: 0.,
        distance: 0.,
    }
}

pub fn shelf_scale(area: Rect) -> f32 {
    // 上界提到 2.6：网格下线后书架独占整屏，书必须按高度长大，
    // 焦点封面目标约为视口高的 46–52%（Gemini 建议）。
    (area.height() / 416.).clamp(0.2, 2.6)
}



// R1c 暂留：以下旧斜轴测 helper 已无调用方，下一段随余量删除。
#[allow(dead_code)] // R1c 暂留
pub fn lane_pitch(area: Rect) -> f32 {
    let scale = shelf_scale(area);
    ((area.width() / scale * 0.043).clamp(14., 18.) + 11.) * scale
}

#[allow(dead_code)]
pub fn lane_pitch_for(area: Rect, count: usize) -> f32 {
    let base = lane_pitch(area);
    if (2..=9).contains(&count) {
        (area.width() / (count as f32 + 3.5)).clamp(base, base * 2.)
    } else {
        base
    }
}

/// P0-1 横屏大档扇形槽距：上限从 2× 放宽到 4×，小书架（≤9 本）
/// 在宽舞台上摊得更开，焦点书左右不再各挂一段空廊道。
#[allow(dead_code)]
pub fn lane_pitch_wide(area: Rect, count: usize) -> f32 {
    let base = lane_pitch(area);
    if (2..=9).contains(&count) {
        (area.width() / (count as f32 + 3.5)).clamp(base, base * 4.)
    } else {
        base
    }
}

/// 按距焦点的槽位数缩小整本书：±1 槽 0.90x、±2 槽 0.82x，
/// 之后每退一槽再乘 0.92（下限 0.55）。边缘书"退到背景"而不只是变暗。
/// 用连续 distance 而不是取整槽号，拖动中途形变保持平滑。
#[allow(dead_code)]
fn slot_shrink(distance: f32) -> f32 {
    let d = distance.abs();
    if d <= 1. {
        1. - 0.10 * d
    } else if d <= 2. {
        0.90 - 0.08 * (d - 1.)
    } else {
        (0.82 * 0.92_f32.powf(d - 2.)).max(0.55)
    }
}

/// 反透视深度压缩：斜轴测投影下厚度方向（书脊 spine 宽 + 封面 depth 向量）
/// 不随距离衰减会显得远端书一样厚。分段线性插值、基线 0.65：
/// d=0 → 1.00，±1 ≈ 0.82，±2 → 0.70，±3 及以外 → 0.65（真实厚度的 0.6–0.7）。
/// 只压"厚度轴"的模长不改方向，书高与书宽(封面面内)不动，
/// 远处书更扁、焦点书更立体；distance 连续，拖动中途不跳变。
#[allow(dead_code)]
fn depth_squeeze(distance: f32) -> f32 {
    let d = distance.abs();
    if d <= 1. {
        1. - 0.18 * d
    } else if d <= 2. {
        0.82 - 0.12 * (d - 1.)
    } else {
        (0.70 - 0.05 * (d - 2.)).max(0.65)
    }
}
/// 书靠近 shelf_area 左右边缘 0..band 时按 smoothstep 渐隐，
/// 取代之前被 painter clip 硬裁的生硬边缘。band = min(48, 宽度 5%, 书宽/2)。
/// 以书"靠内"的边衡量：从左侧滑入的书在左缘离开左 band 后即全亮——
/// fade 起点是书的一半以上宽出屏，而不是刚碰到屏幕边缘就减 alpha；
/// 书宽/2 上限保证窄书（书宽 < 2·band）也满足同一约束。
fn edge_fade(bounds: Rect, area: Rect) -> f32 {
    let band = 48.0_f32
        .min(area.width() * 0.05)
        .min(bounds.width() * 0.5)
        .max(1.);
    let left = motion::smooth((bounds.max.x - area.left()) / band);
    let right = motion::smooth((area.right() - bounds.min.x) / band);
    left.min(right)
}

/// S1-R1c · 单点透视书架：geometry 全线走 perspective_volume（R1b helper），
/// 旧斜轴测核心退役。返回体按 |distance| 从远到近排序：绘制顺取
///（近者盖远者），命中用 .rev()（交叠处看见谁就点到谁）。
/// lane 窗口/小书架环绕透明度/入场 ink+沉降/边缘渐隐沿用既有语义。
pub fn geometry_wide(
    area: Rect,
    count: usize,
    focus: f32,
    entrance: f32,
    _wide: bool,
) -> Vec<Volume> {
    if count == 0 {
        return Vec::new();
    }
    let focus = if count == 1 { 0. } else { focus };
    let s = shelf_scale(area);
    let width = area.width();
    let stage = shelf_stage(area, s);
    let pitch = stage.pitch;
    let first = -(count as i32 / 2);
    let last = first + count as i32 - 1;
    let edge = (width / 2. / pitch.max(1.)).ceil() as i32 + 3;
    // floor is deliberate: the wrapping window changes at integral lane seams.
    let center = focus.floor() as i32;
    let lanes = if count == 1 {
        0..=0
    } else if count <= 9 {
        center + first..=center + last + 1
    } else {
        center - edge..=center + edge
    };
    let axis = area.center().x;
    let mut volumes: Vec<Volume> = lanes
        .filter_map(|lane| {
            let distance = lane as f32 - focus;
            let opacity = if (2..=9).contains(&count) {
                (distance - first as f32 + 1.)
                    .clamp(0., 1.)
                    .min((last as f32 + 1. - distance).clamp(0., 1.))
            } else {
                1.
            };
            if opacity <= 0.00001 {
                return None;
            }
            let weight = motion::weight(distance);
            let start = ((distance + 8.) / 24.).clamp(0., 0.65);
            let ink = motion::cubic(
                ((entrance - start) / 0.35).clamp(0., 1.),
                0.215,
                0.61,
                0.355,
                1.,
            );
            let phase = entrance * motion::ENTRANCE as f32 / 1.7 - distance * 0.075;
            let crest = (1. + (phase * std::f32::consts::TAU).sin()) * 0.5;
            // 入场沉降波：整本平移（只在入场数帧非零，静止不持续重绘）。
            let load = -9. * crest * crest * (1. - ink) * s;
            let book = perspective_volume(&stage, axis, s, distance, weight, vec2(0., load));
            let volume = Volume {
                lane,
                index: lane.rem_euclid(count as i32) as usize,
                front: book.front,
                face: book.face,
                face_size: book.face_size,
                cover: book.cover,
                cap: book.cap,
                thickness: book.thickness,
                height: book.height,
                scale: s * (0.84 + (1.03 - 0.84) * weight.clamp(0., 1.)),
                ink,
                opacity,
                fade: 1.,
                lift: weight,
                distance,
            };
            // 焦点槽位不渐隐（|distance|<=0.5）：书群居中时焦点书永远在
            // 带内；拖飞/归位途中 focus 未取整时仍按焦点书对待。
            Some(Volume {
                fade: if distance.abs() <= 0.5 {
                    1.
                } else {
                    edge_fade(volume.bounds(), area)
                },
                ..volume
            })
        })
        .collect();
    volumes.sort_by(|a, b| b.distance.abs().total_cmp(&a.distance.abs()));
    volumes
}


// ===== S1-R1b · 单点透视投影 helper（独立数学，不接入口） =====
// 参考 yejian-studio draw3DBook 与 yj-proto/light.png：铰链在最近 z，
// 封面前缘远去 +z = W·sin(yaw)，书脊后缘远去 1.15D·cos(yaw)；
// 单点透视按 focal/(focal+z) 缩放顶/底缘。下一轮 geometry 接线时
// 直接消费本 helper，不复制旧斜轴测逻辑。

/// 舞台参数：地板线、书高上限、真实封面宽、书厚、焦距、槽距与侧扩。
pub struct Stage {
    pub floor: f32,
    pub hmax: f32,
    pub wb: f32,
    pub depth: f32,
    pub focal: f32,
    pub pitch: f32,
    pub fan_max: f32,
}

pub fn shelf_stage(area: Rect, s: f32) -> Stage {
    let h = area.height();
    let w = area.width();
    let hmax = (0.68 * h).min(0.42 * w);
    let wb = hmax * 118. / 166.;
    Stage {
        floor: area.top() + 0.84 * h,
        hmax,
        wb,
        depth: (0.145 * wb).clamp(16. * s, 28. * s),
        focal: 3. * hmax,
        pitch: (0.175 * w).min(0.76 * wb),
        fan_max: (44. * s).min(0.24 * wb),
    }
}

/// 一本书的透视投影输出：front 书脊、face 封面、cover 裁后封面框、
/// cap 顶口四角、真实裁后 face_size。
pub struct PerspectiveBook {
    pub front: Plane,
    pub face: Plane,
    pub cover: Plane,
    pub cap: [Pos2; 4],
    pub face_size: Vec2,
    pub thickness: f32,
    pub height: f32,
}

/// 单本书的透视面片构造。distance 相对焦点（槽位，连续）；
/// weight = motion::weight(distance)。偏航 lerp(.88,.19,weight)、
/// 缩放 lerp(.84,1.03,weight)、底偏移 min(3.2|d|,10)s、抬升 16s·weight、
/// 视平线 bottom−.46H、焦距 3Hmax——焦点跨半槽时全部顶点连续变化。
pub fn perspective_volume(
    stage: &Stage,
    axis_x: f32,
    s: f32,
    distance: f32,
    weight: f32,
    drop: Vec2,
) -> PerspectiveBook {
    let weight = weight.clamp(0., 1.);
    let params = crate::params::params();
    let yaws = &params.shelf;
    let yaw = yaws.yaw_side + (yaws.yaw_focus - yaws.yaw_side) * weight;
    let k = 0.84 + (1.03 - 0.84) * weight;
    let cover_h = stage.hmax * k;
    let cover_w = stage.wb * k;
    let fan = distance.signum() * (1. - weight) * stage.fan_max;
    let cx = axis_x + distance * stage.pitch + fan;
    let y_off = (3.2 * distance.abs()).min(10.) * s;
    let lift_y = 16. * s * weight;
    let bottom_y = stage.floor + y_off;
    let eye_y = bottom_y - cover_h * 0.46;
    let near_bot_y = bottom_y - lift_y;
    let near_top_y = near_bot_y - cover_h;
    let (sin_y, cos_y) = yaw.sin_cos();
    let vis_cover_w = (cover_w * cos_y).max(12.);
    let vis_spine_w = (stage.depth * sin_y).max(5.);
    let total_w = vis_spine_w + vis_cover_w;
    let spine_back_x = cx - total_w * 0.5;
    let hinge_x = spine_back_x + vis_spine_w;
    let fore_x = hinge_x + vis_cover_w;
    let p_far = stage.focal / (stage.focal + cover_w * sin_y);
    let p_back = stage.focal / (stage.focal + 1.15 * stage.depth * cos_y);
    let far_top_y = eye_y + (near_top_y - eye_y) * p_far;
    let far_bot_y = eye_y + (near_bot_y - eye_y) * p_far;
    let back_top_y = eye_y + (near_top_y - eye_y) * p_back;
    let back_bot_y = eye_y + (near_bot_y - eye_y) * p_back;
    let shift = |pl: Plane| Plane {
        origin: pl.origin + drop,
        ..pl
    };
    let front = shift(Plane::from_corners(
        pos2(spine_back_x, back_top_y),
        pos2(hinge_x, near_top_y),
        pos2(hinge_x, near_bot_y),
        pos2(spine_back_x, back_bot_y),
    ));
    let face = shift(Plane::from_corners(
        pos2(hinge_x, near_top_y),
        pos2(fore_x, far_top_y),
        pos2(fore_x, far_bot_y),
        pos2(hinge_x, near_bot_y),
    ));
    PerspectiveBook {
        front,
        face,
        cover: face.sub(0.03, 0.02, 0.94, 0.96),
        cap: [
            pos2(spine_back_x, back_top_y) + drop,
            pos2(hinge_x, near_top_y) + drop,
            pos2(fore_x, far_top_y) + drop,
            pos2(spine_back_x, back_top_y) + vec2(fore_x - hinge_x, far_top_y - near_top_y) + drop,
        ],
        face_size: vec2(cover_w * 0.94, cover_h * 0.96),
        thickness: vis_spine_w,
        height: cover_h,
    }
}
fn polygon(p: &Painter, points: Vec<Pos2>, fill: Color32, stroke: Stroke) {
    p.add(Shape::convex_polygon(points, fill, stroke));
}

/// 焦点压暗系数：随槽距衰减、随未抬升加深，夜间 ×1.45。
/// 纯函数抽出——昼夜行为的机械断言不依赖离屏渲染。
fn focus_dim(distance: f32, lift: f32, dark: bool) -> f32 {
    ((distance.abs().min(1.5) / 1.5) * 0.055 + (1. - lift) * 0.055) * if dark { 1.45 } else { 1. }
}
fn flat(p: &Painter, plane: Plane, color: Color32) {
    polygon(
        p,
        vec![
            plane.point(0., 0.),
            plane.point(1., 0.),
            plane.point(1., 1.),
            plane.point(0., 1.),
        ],
        color,
        Stroke::NONE,
    );
}
fn ellipse(p: &Painter, center: Pos2, radius: Vec2, fill: Color32) {
    let points: Vec<Pos2> = (0..24)
        .map(|i| {
            let angle = i as f32 / 24. * std::f32::consts::TAU;
            center + vec2(radius.x * angle.cos(), radius.y * angle.sin())
        })
        .collect();
    polygon(p, points, fill, Stroke::NONE);
}

fn gradient(p: &Painter, points: &[Pos2], direction: Vec2, first: Color32, last: Color32) {
    let bounds = Rect::from_points(points);
    let half = bounds.size() * direction * 0.5;
    let mut mesh = Mesh::default();
    for &pos in points {
        let factor =
            ((pos - (bounds.center() - half)).dot(half) / (2. * half.length_sq())).clamp(0., 1.);
        mesh.colored_vertex(pos, first.lerp_to_gamma(last, factor));
    }
    for i in 2..points.len() as u32 {
        mesh.add_triangle(0, i - 1, i);
    }
    p.add(Shape::mesh(mesh));
}

/// 书底足迹四角：铰链底角 → 前缘底角 → 封面深底角 → 书脊后底角，全部
/// 用 Plane.point 底边（v=1）求值——horizontal 是顶边向量，底边方向还要
/// 加 skew，顶边平移在透视下歪斜插进搁板立面。
/// 共边身份：书脊前缘即铰链，front(1,·) ≡ face(0,·)；front(0,·) 才是
/// 书脊后缘。深底角仿射补全 spine_back + (fore − hinge)。
pub fn foot_quad(volume: &Volume) -> [Pos2; 4] {
    let hinge = volume.front.point(1., 1.);
    let fore = volume.face.point(1., 1.);
    let spine_back = volume.front.point(0., 1.);
    [hinge, fore, spine_back + (fore - hinge), spine_back]
}

/// 搁板顶缘线与立面底缘：舞台绘制与阴影裁切共用同一出处。
pub fn shelf_ledge(area: Rect, volumes: &[Volume]) -> Option<(f32, f32)> {
    if volumes.is_empty() {
        return None;
    }
    let bottom = |v: &Volume| v.front.point(0., 1.).y;
    let resting = volumes
        .iter()
        .filter(|v| v.distance.abs() >= 0.6 && v.distance.abs() <= 2.5)
        .map(bottom)
        .fold(f32::NEG_INFINITY, f32::max);
    let raw_ledge_y = if resting.is_finite() {
        resting
    } else {
        volumes.iter().map(bottom).fold(f32::NEG_INFINITY, f32::max)
    };
    if !raw_ledge_y.is_finite() {
        return None;
    }
    let min_y = area.top() + area.height() * 0.55;
    let ledge_y = raw_ledge_y.clamp(min_y, (area.bottom() - 22.).max(min_y));
    // 立面底对齐最深书底+接触余量：侧位书底沿沉降斜线低过顶缘。
    let bottom_edge = volumes
        .iter()
        .map(|v| foot_quad(v).iter().map(|pt| pt.y).fold(f32::NEG_INFINITY, f32::max))
        .fold(f32::NEG_INFINITY, f32::max);
    let facade = (bottom_edge + 3. - ledge_y).max(12.);
    let ledge_bottom = (ledge_y + facade).min(area.bottom() - 2.).max(ledge_y - 8.);
    Some((ledge_y, ledge_bottom))
}

/// 阴影顶点参数：内圈贴真实足迹四角，沿外法线膨胀出接触/环境两环。
pub struct FloorShadowParts {
    pub corners: [Pos2; 4],
    pub normals: [Vec2; 4],
}

pub fn floor_shadow_parts(volume: &Volume) -> FloorShadowParts {
    let pts = foot_quad(volume);
    // 屏幕空间外法线：阴影严格沿足迹外法线膨胀，竖直下落会把上收的
    // 封面斜边画成脱节斜楔。
    let center = (pts[0] + pts[2].to_vec2()).to_vec2() * 0.5;
    let center = pos2(center.x, center.y);
    let edge_normal = |a: Pos2, b: Pos2| {
        let d = b - a;
        let n = vec2(d.y, -d.x);
        if n.length() < 0.01 {
            vec2(0., 1.)
        } else {
            let n = n.normalized();
            if (a + n - center).length_sq() > (a - center).length_sq() { n } else { -n }
        }
    };
    let n01 = edge_normal(pts[0], pts[1]);
    let n12 = edge_normal(pts[1], pts[2]);
    let n23 = edge_normal(pts[2], pts[3]);
    let n30 = edge_normal(pts[3], pts[0]);
    // 顶点外法线 = 两邻边法线之和归一（角部斜向均匀膨胀）。
    let corner_n = |m: Vec2, n: Vec2| {
        let s = m + n;
        if s.length() < 0.01 { n } else { s.normalized() }
    };
    FloorShadowParts {
        corners: pts,
        normals: [corner_n(n30, n01), corner_n(n01, n12), corner_n(n12, n23), corner_n(n23, n30)],
    }
}

/// 验收专用阴影开关：floorscan 用开/关对照隔离阴影贡献。
pub static FLOOR_SHADOW_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

pub fn floor_shadow_enabled() -> bool {
    FLOOR_SHADOW_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 书架整排阴影：落在搁板台面上，裁到立面底缘以下不画。详情页
/// 直接调 paint_floor_one 不受此裁切（detail 卡没有搁板）。
pub fn paint_floor(p: &Painter, volumes: &[Volume], dark: bool, ledge: Option<(f32, f32)>) {
    for volume in volumes {
        let p = match ledge {
            Some((_, bottom)) => p.with_clip_rect(p.clip_rect().intersect(Rect::from_min_max(
                pos2(f32::NEG_INFINITY, f32::NEG_INFINITY),
                pos2(f32::INFINITY, bottom),
            ))),
            None => p.clone(),
        };
        paint_floor_one(&p, volume, dark);
    }
}

fn radial_glow(p: &Painter, center: Pos2, rx: f32, ry: f32, rgb: [u8; 3], center_a: f32, mid_a: f32) {
    let color = |a: f32| Color32::from_rgba_unmultiplied(rgb[0], rgb[1], rgb[2], (a * 255.).round() as u8);
    const SEGMENTS: u32 = 32;
    let mut mesh = Mesh::default();
    mesh.colored_vertex(center, color(center_a));
    for ring in 0..2 {
        let (scale, tint) = if ring == 0 { (0.45, color(mid_a)) } else { (1.0, Color32::TRANSPARENT) };
        for i in 0..SEGMENTS {
            let angle = i as f32 / SEGMENTS as f32 * std::f32::consts::TAU;
            mesh.colored_vertex(center + vec2(rx * scale * angle.cos(), ry * scale * angle.sin()), tint);
        }
    }
    for i in 0..SEGMENTS {
        let j = (i + 1) % SEGMENTS;
        mesh.indices.extend([0, 1 + i, 1 + j]);
        let (ii, ij, oi, oj) = (1 + i, 1 + j, 1 + SEGMENTS + i, 1 + SEGMENTS + j);
        mesh.indices.extend([ii, oi, oj, ii, oj, ij]);
    }
    p.add(Shape::mesh(mesh));
}

fn vertical_gradient_rect(p: &Painter, rect: Rect, top: Color32, bottom: Color32) {
    let mut mesh = Mesh::default();
    mesh.colored_vertex(rect.left_top(), top);
    mesh.colored_vertex(rect.right_top(), top);
    mesh.colored_vertex(rect.right_bottom(), bottom);
    mesh.colored_vertex(rect.left_bottom(), bottom);
    mesh.indices.extend([0, 1, 2, 0, 2, 3]);
    p.add(Shape::mesh(mesh));
}

fn vertical_fade_rect(p: &Painter, rect: Rect, rgb: [u8; 3], alpha: u8) {
    let top = Color32::from_rgba_unmultiplied(rgb[0], rgb[1], rgb[2], alpha);
    vertical_gradient_rect(p, rect, top, Color32::TRANSPARENT);
}

/// Gallery staging behind the shelf: pale sunlit hinoki in light mode; a
/// 2700K spotlight over brushed walnut in dark mode, both keyed by cover pixels.
pub fn paint_stage_atmosphere(bg: &Painter, p: &Painter, area: Rect, volumes: &[Volume], aura: [u8; 3], dark: bool) {
    if volumes.is_empty() { return; }
    let focus = volumes.iter().min_by(|a, b| a.distance.abs().total_cmp(&b.distance.abs()));
    let focus_x = focus.map(|volume| volume.bounds().center().x).unwrap_or(area.center().x);
    let Some((ledge_y, ledge_bottom)) = shelf_ledge(area, volumes) else { return; };
    let ledge_rect = Rect::from_min_max(
        pos2(area.left() + area.width() * 0.03, ledge_y - 10.),
        pos2(area.right() - area.width() * 0.03, ledge_bottom),
    );
    if dark {
        radial_glow(bg, pos2(focus_x, ledge_y - area.height() * 0.34), (area.width() * 0.44).max(180.), (area.height() * 0.46).max(150.), aura, 0.30, 0.12);
        radial_glow(bg, pos2(focus_x, area.top() + 8.), (area.width() * 0.32).max(140.), (area.height() * 0.38).max(130.), [255, 226, 184], 0.14, 0.05);
        p.rect_filled(ledge_rect, 4., Color32::from_rgb(24, 21, 18));
        vertical_gradient_rect(p, ledge_rect, Color32::from_rgb(32, 28, 24), Color32::from_rgb(15, 13, 11));
        let clipped = p.with_clip_rect(ledge_rect);
        radial_glow(&clipped, pos2(focus_x, ledge_rect.top() + 6.), (area.width() * 0.30).max(110.), 16., aura, 0.32, 0.10);
        p.line_segment(
            [ledge_rect.left_top(), ledge_rect.right_top()],
            Stroke::new(1.0, Color32::from_rgba_unmultiplied(aura[0], aura[1], aura[2], 68)),
        );
    } else {
        radial_glow(bg, pos2(focus_x, ledge_y - area.height() * 0.32), (area.width() * 0.40).max(160.), (area.height() * 0.42).max(140.), aura, 0.11, 0.04);
        radial_glow(bg, pos2(area.right() - area.width() * 0.22, area.top() + 24.), (area.width() * 0.45).max(180.), (area.height() * 0.40).max(140.), [255, 248, 232], 0.24, 0.08);
        vertical_fade_rect(p, Rect::from_min_max(
            pos2(ledge_rect.left() + 8., ledge_rect.bottom()),
            pos2(ledge_rect.right() - 8., ledge_rect.bottom() + 18.),
        ), [68, 50, 28], 36);
        p.rect_filled(ledge_rect, 4., Color32::from_rgb(230, 217, 194));
        vertical_gradient_rect(p, ledge_rect, Color32::from_rgb(236, 225, 206), Color32::from_rgb(223, 208, 183));
        let lip_top = ledge_rect.top() + ledge_rect.height() * 0.60;
        p.rect_filled(Rect::from_min_max(pos2(ledge_rect.left(), lip_top), ledge_rect.max), 0., Color32::from_rgb(206, 189, 163));
        for v in [0.30, 0.48, 0.78] {
            let y = ledge_rect.top() + ledge_rect.height() * v;
            p.line_segment(
                [pos2(ledge_rect.left() + 18., y), pos2(ledge_rect.right() - 18., y)],
                Stroke::new(0.7, Color32::from_rgba_unmultiplied(164, 138, 102, 24)),
            );
        }
        p.line_segment([ledge_rect.left_top(), ledge_rect.right_top()], Stroke::new(1.0, Color32::from_rgba_unmultiplied(255, 252, 245, 185)));
    }
}

/// 单本书的接触阴影 + 小范围环境投影（paint_floor 的循环体；详情页立体
/// 封面复用同一条阴影链路）。Apple Books × 实体书脊自然落桌阴影：
/// 双层羽化暗色网格，无高光棱线、无长斜尾——旧版 (255,252,240) lit 条与
/// vec2(-10,10) tail 在斜轴测下糊成亮白斜楔花屏（S2a 根因，2026-11-24）。
pub fn paint_floor_one(p: &Painter, volume: &Volume, dark: bool) {
    // 暖炭黑（不是纸底灰——旧暖灰在亮部斜拼处显白）。
    let ink = if dark {
        Color32::from_rgb(4, 3, 2)
    } else {
        Color32::from_rgb(32, 26, 20)
    };
    if !floor_shadow_enabled() {
        return;
    }
    {
        let volume = volume;
        let lift = volume.lift;
        // 焦点书（detail_volume 的 distance=0 同档）阴影更实一档：
        // 书被抽出放大后仍要"压"住搁板，不能像邻书一样轻。
        let focus = if volume.distance.abs() <= 0.5 { 1.18 } else { 1. };
        // 与 paint_body 同款的景深衰减：每退一槽阴影也淡 13%。
        let dim = 1. - 0.13 * volume.distance.abs().min(3.);
        let alpha = volume.opacity * volume.fade * dim;
        // 阴影锚真实底缘（foot_quad 底边求值），随 pull/lift 跟书走。
        // 双层阴影（全部屏幕空间）：
        // ①接触影：贴书底缘 2–3.5pt·scale 的最实窄带，随 lift 变薄变淡；
        // ②环境影：再向外 ≤6–8pt·scale 的极低透明羽化渐隐。
        // 两圈顶点同 mesh——足迹几何退化（morph 中）时环宽收缩不炸形。
        let scale = volume.scale;
        let band = (if focus > 1. { 3.4 } else { 2.9 } - 0.9 * lift).max(1.4) * scale;
        let spread = (6.0 + 2.0 * lift) * scale;
        let parts = floor_shadow_parts(volume);
        let pts = parts.corners;
        let corner = parts.normals;
        let contact = (0.30 - 0.16 * lift).max(0.08) * alpha * focus; // ①最实
        let ambient = (0.085 - 0.04 * lift).max(0.03) * alpha * focus.min(1.1); // ②极淡
        // 内圈：贴底四点，书脊侧略深、封面侧略浅。
        let inner_a = [contact * 1.25, contact, contact * 0.9, contact * 0.55]
            .map(|a| a.min(0.4));
        let mut mesh = Mesh::default();
        for (pos, a) in pts.iter().zip(inner_a) {
            mesh.colored_vertex(*pos, ink.gamma_multiply(a));
        }
        // 中圈（接触影外缘）：带内陡降到略高于环境值。
        for (i, pos) in pts.iter().enumerate() {
            mesh.colored_vertex(*pos + corner[i] * band, ink.gamma_multiply(ambient * 1.15));
        }
        // 外圈（环境影外缘 → 全透明）。
        for (i, pos) in pts.iter().enumerate() {
            mesh.colored_vertex(
                *pos + corner[i] * (band + spread),
                Color32::TRANSPARENT,
            );
        }
        // 三环条带：0-3 底缘 → 4-7 中圈 → 8-11 外圈，每环四个四边形。
        for (a, b) in [(0u32, 4u32), (4, 8)] {
            for i in 0..4u32 {
                let j = (i + 1) % 4;
                mesh.add_triangle(a + i, a + j, b + j);
                mesh.add_triangle(a + i, b + j, b + i);
            }
        }
        p.add(Shape::mesh(mesh));
        // ③搁板基准线：沿真实剪影边（铰链→前缘、铰链→书脊后底角）——
        // 旧实现对角线斜穿书底内侧，日间在立面上是斜亮纹。
        let line_alpha = (0.24 - 0.10 * lift).max(0.06) * alpha * focus;
        let stroke = Stroke::new(1.0, ink.gamma_multiply(line_alpha));
        p.line_segment([pts[0] + corner[0], pts[1] + corner[1]], stroke);
        p.line_segment([pts[0] + corner[0], pts[3] + corner[3]], stroke);
    }
}

// Sample the same center crop on the shelf, in flight and on the detail page.
fn cover_uv(texture: &TextureHandle, face: Vec2) -> Rect {
    let scale = texture.size_vec2() / face;
    Rect::from_center_size(pos2(0.5, 0.5), Vec2::splat(scale.min_elem()) / scale)
}

// egui-wgpu uploads every texture with a single mip level and a linear
// sampler, so a 500px cover shrunk into a ~120px oblique shelf face aliases.
// GPU mip generation would need a custom blit pipeline inside the vendored
// renderer; the lightweight stand-in is a CPU mip chain uploaded as extra
// textures, with the level picked per paint from the projected footprint.
/// Extract a luminous ambient accent from real cover pixels. Saturated,
/// mid-luminance pixels dominate; near-black linework and white paper only
/// contribute a small baseline so the result tracks illustration color.
pub fn extract_aura(image: &ColorImage) -> [u8; 3] {
    let mut n = 0u32;
    let mut avg = [0f32; 3];
    let mut sum = [0f32; 3];
    let mut w_sum = 0f32;
    for pixel in &image.pixels {
        if pixel.a() < 128 {
            continue;
        }
        n += 1;
        let rgb = [pixel.r() as f32, pixel.g() as f32, pixel.b() as f32];
        for i in 0..3 {
            avg[i] += rgb[i];
        }
        let max = rgb[0].max(rgb[1]).max(rgb[2]);
        let min = rgb[0].min(rgb[1]).min(rgb[2]);
        let sat = if max > 0. { (max - min) / max } else { 0. };
        let lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255.;
        let lum_w = (1. - (lum - 0.50).abs() * 1.6).max(0.05);
        let w = (sat * sat * 3.0 + 0.06) * lum_w;
        for i in 0..3 {
            sum[i] += rgb[i] * w;
        }
        w_sum += w;
    }
    let mut rgb = if w_sum > 0.01 {
        [sum[0] / w_sum, sum[1] / w_sum, sum[2] / w_sum]
    } else if n > 0 {
        [avg[0] / n as f32, avg[1] / n as f32, avg[2] / n as f32]
    } else {
        [188., 136., 84.]
    };
    let peak = rgb[0].max(rgb[1]).max(rgb[2]).max(1.);
    if peak < 175. {
        let scale = 175. / peak;
        rgb = [
            (rgb[0] * scale).min(255.),
            (rgb[1] * scale).min(255.),
            (rgb[2] * scale).min(255.),
        ];
    }
    [
        rgb[0].round().clamp(0., 255.) as u8,
        rgb[1].round().clamp(0., 255.) as u8,
        rgb[2].round().clamp(0., 255.) as u8,
    ]
}

/// Pre-scaled tiers of one cover: levels[i] is 1/2^i of the artwork.
pub struct CoverMips {
    levels: Vec<TextureHandle>,
    aura: [u8; 3],
}
impl CoverMips {
    /// [base, /2, /4, ...] textures for image; the base itself is always
    /// levels[0] so callers keep one lookup path for every paint.
    pub fn upload(ctx: &Context, name: &str, image: &ColorImage) -> Self {
        let tiers = cover_mip_tiers(image);
        let aura = extract_aura(tiers.last().unwrap_or(image));
        let levels = tiers
            .into_iter()
            .enumerate()
            .map(|(i, tier)| ctx.load_texture(format!("{name}-m{i}"), tier, TextureOptions::LINEAR))
            .collect();
        Self { levels, aura }
    }
    /// Pixel-sampled ambient accent computed once from the smallest tier.
    pub fn aura(&self) -> [u8; 3] {
        self.aura
    }
    /// GPU memory across every tier, for the cover cache byte budget.
    pub fn bytes(&self) -> usize {
        self.levels
            .iter()
            .map(|level| level.size()[0] * level.size()[1] * 4)
            .sum()
    }
    /// Full-resolution artwork: flight and the detail card want sharpness.
    pub fn base(&self) -> &TextureHandle {
        &self.levels[0]
    }
    /// Deepest tier whose center-crop texels still oversample the on-screen
    /// plane footprint (in points) by more than MIP_PICK_RATIO on either
    /// axis — the isotropic-mip stand-in for the oblique squash. Smaller
    /// picks trade the remaining shimmer for softness.
    pub fn pick(&self, plane: Plane, face: Vec2, ppp: f32) -> &TextureHandle {
        let screen = vec2(
            plane.horizontal.length() * ppp,
            plane.vertical.length() * ppp,
        );
        let mut level = &self.levels[0];
        for next in &self.levels[1..] {
            let scale = next.size_vec2() / face;
            let texels = face * scale.min_elem();
            if texels.x / screen.x.max(1.) > MIP_PICK_RATIO
                || texels.y / screen.y.max(1.) > MIP_PICK_RATIO
            {
                level = next;
            } else {
                break;
            }
        }
        level
    }
}
/// The cover texture for one paint call: mip tier when the cache has one,
/// the plain handle otherwise. face is the un-projected cover size that
/// cover_uv crops against (shelf volumes pass shelf_face(plane)).
pub fn cover_pick<'a>(
    mips: Option<&'a CoverMips>,
    plain: Option<&'a TextureHandle>,
    plane: Plane,
    face: Vec2,
    ppp: f32,
) -> Option<&'a TextureHandle> {
    mips.map(|mips| mips.pick(plane, face, ppp)).or(plain)
}
/// Halve a tier each step until the small edge would drop below 64px, capped
/// at three downscales — enough for shelf faces from ~60px to full screen.
fn cover_mip_tiers(image: &ColorImage) -> Vec<ColorImage> {
    let mut tiers = vec![image.clone()];
    for _ in 0..3 {
        let (w, h) = (tiers.last().unwrap().width(), tiers.last().unwrap().height());
        if w / 2 < 64 || h / 2 < 64 {
            break;
        }
        tiers.push(halve(tiers.last().unwrap()));
    }
    tiers
}
/// 2x box downsample in premultiplied alpha so dark edges do not bleed.
fn halve(image: &ColorImage) -> ColorImage {
    let (w, h) = (image.width(), image.height());
    let (tw, th) = (w / 2, h / 2);
    let mut pixels = Vec::with_capacity(tw * th);
    for y in 0..th {
        for x in 0..tw {
            let mut sum = [0u32; 4];
            for dy in 0..2 {
                for dx in 0..2 {
                    let p = image.pixels[(y * 2 + dy) * w + x * 2 + dx];
                    sum[3] += p.a() as u32;
                    sum[0] += p.r() as u32 * p.a() as u32;
                    sum[1] += p.g() as u32 * p.a() as u32;
                    sum[2] += p.b() as u32 * p.a() as u32;
                }
            }
            let a = (sum[3] + 2) / 4;
            // sum stores r*a etc, so un-premultiplying the 2x2 mean only
            // divides by the mean alpha — an extra *255 would clamp to white.
            let channel = |premul: u32| {
                (((premul + 2) / 4 + a / 2) / a.max(1)).min(255) as u8
            };
            pixels.push(Color32::from_rgba_premultiplied(
                channel(sum[0]),
                channel(sum[1]),
                channel(sum[2]),
                a as u8,
            ));
        }
    }
    ColorImage {
        size: [tw, th],
        source_size: vec2(w as f32 / 2., h as f32 / 2.),
        pixels,
    }
}
/// Step to the next tier only while texels still oversample screen pixels by
/// more than this on the more-compressed axis — ceil(lod) mip selection.
const MIP_PICK_RATIO: f32 = 1.5;

fn cover_rows(face: Vec2) -> Vec<f32> {
    let mut rows: Vec<_> = (0..=32).map(|i| i as f32 / 32.).collect();
    for i in 1..=8 {
        let y = 8. / face.y * (1. - (i as f32 * std::f32::consts::FRAC_PI_2 / 8.).cos());
        rows.extend([y, 1. - y]);
    }
    rows.sort_by(f32::total_cmp);
    rows.dedup();
    rows
}

fn corner_inset(face: Vec2, v: f32) -> f32 {
    // Fold to the nearer edge on a dyadic grid: mirrored `v` snap to the same
    // representable value, so the cover mesh stays exactly symmetric.
    let edge = ((v.min(1. - v)) * 4096.).round() / 4096.;
    let corner = (edge * face.y / 8.).min(1.);
    (8. / face.x) * (1. - (1. - (1. - corner).powi(2)).max(0.).sqrt())
}

fn cover_mesh(
    texture: &TextureHandle,
    face: Vec2,
    rows: &[f32],
    columns: u32,
    point: impl Fn(f32, f32) -> Pos2,
) -> Mesh {
    let uv = cover_uv(texture, face);
    let mut mesh = Mesh::with_texture(texture.id());
    mesh.vertices.reserve(rows.len() * columns as usize);
    for &v in rows {
        let inset = corner_inset(face, v);
        for col in 0..columns {
            let u = inset + (1. - 2. * inset) * col as f32 / (columns - 1) as f32;
            mesh.vertices.push(Vertex {
                pos: point(u, v),
                uv: uv.lerp_inside(vec2(u, v)),
                color: Color32::WHITE,
            });
        }
    }
    for row in 0..rows.len() as u32 - 1 {
        for col in 0..columns - 1 {
            let a = row * columns + col;
            mesh.indices
                .extend([a, a + columns, a + 1, a + 1, a + columns, a + columns + 1]);
        }
    }
    mesh
}

pub fn paint_art(p: &Painter, plane: Plane, face: Vec2, texture: &TextureHandle, paper: Color32) {
    paint_art_alpha(p, plane, face, texture, paper, 1.);
}

/// Same rounded center crop as `paint_art`, with the artwork tinted by
/// `alpha` so covers can fade in over the paper backing placeholder.
pub fn paint_art_alpha(
    p: &Painter,
    plane: Plane,
    face: Vec2,
    texture: &TextureHandle,
    paper: Color32,
    alpha: f32,
) {
    // A flat panel needs only corner rows and two columns.
    let mut rows = vec![0., 1.];
    for i in 1..=8 {
        let y = 8. / face.y * (1. - (i as f32 * std::f32::consts::FRAC_PI_2 / 8.).cos());
        rows.extend([y, 1. - y]);
    }
    rows.sort_by(f32::total_cmp);
    let mut mesh = cover_mesh(texture, face, &rows, 2, |u, v| plane.point(u, v));
    let tint = Color32::from_rgba_unmultiplied(
        255,
        255,
        255,
        (alpha.clamp(0., 1.) * 255.).round() as u8,
    );
    for vertex in &mut mesh.vertices {
        vertex.color = tint;
    }
    paint_paper_mesh(p, mesh, paper);
}

fn paint_paper_mesh(p: &Painter, artwork: Mesh, paper: Color32) {
    let mut backing = Mesh {
        indices: artwork.indices.clone(),
        ..Default::default()
    };
    for vertex in &artwork.vertices {
        backing.colored_vertex(vertex.pos, paper);
    }
    p.add(Shape::mesh(backing));
    p.add(Shape::mesh(artwork));
}

/// Text is transformed along with its physical face, including atlas UVs.
fn affine_text(
    p: &Painter,
    plane: Plane,
    unit: Vec2,
    pos: Pos2,
    text: &str,
    size: f32,
    color: Color32,
    mono: bool,
) {
    let font = if mono {
        FontId::monospace(size)
    } else {
        FontId::proportional(size)
    };
    let galley = p.layout_no_wrap(text.into(), font, color);
    let atlas = p.ctx().fonts(|f| f.font_image_size());
    for row in &galley.rows {
        let mut mesh = row.visuals.mesh.clone();
        for vertex in &mut mesh.vertices {
            let local = vertex.pos + row.pos.to_vec2() + pos.to_vec2();
            vertex.pos = plane.point(local.x / unit.x.max(1.), local.y / unit.y.max(1.));
            vertex.uv.x /= atlas[0] as f32;
            vertex.uv.y /= atlas[1] as f32;
        }
        p.add(Shape::mesh(mesh));
    }
}

pub fn paint_volume(
    p: &Painter,
    volume: &Volume,
    title: &str,
    cover: Option<&TextureHandle>,
    dark: bool,
    hide_cover: bool,
    selected: bool,
) {
    let mut faded = p.clone();
    faded.multiply_opacity(volume.opacity * volume.fade);
    paint_body(
        &faded,
        volume,
        title,
        // R1d：静止取色与飞行 mesh 同源——用透视几何真实裁后的 face_size，
        // 不再用旧 .66 斜轴测反推（反推宽度过大导致封面取色偏窄、落架瞬跳）。
        volume.face_size,
        cover,
        dark,
        hide_cover,
        selected,
        true,
    );
}

/// P1-6: detail-page cover paints the same solid book. Shelf furniture
/// (NO.xxx index, spine number, selection dot, distance dimming) is
/// omitted; the vertical spine title stays so the book reads as the same
/// volume pulled off the shelf.
pub fn paint_detail_volume(
    p: &Painter,
    volume: &Volume,
    title: &str,
    cover: Option<&TextureHandle>,
    dark: bool,
) {
    paint_body(
        p,
        volume,
        title,
        // detail_volume 的 face_size 即 detail_face 同款未投影尺寸，统一走它。
        volume.face_size,
        cover,
        dark,
        false,
        false,
        false,
    );
}

/// face (paper frame + cover art / ink fallback), cap top (gradient +
/// page striations), front spine (lit ridge, gutter line, vertical title)
/// — one shared draw path for the shelf and the detail page.
/// shelf_furniture enables shelf-only furniture: lane index, NO.xxx,
/// selection dot, distance dimming.
fn paint_body(
    p: &Painter,
    volume: &Volume,
    title: &str,
    face: Vec2,
    cover: Option<&TextureHandle>,
    dark: bool,
    hide_cover: bool,
    selected: bool,
    shelf_furniture: bool,
) {
    let scale = volume.scale;
    // 排版基准：透视面片非仿射，文字按未投影排印单位放置、经面内分数
    // 走 point(u,v)——双线性扭曲自动压缩字形，书脊文字贴在透视书脊面。
    // face_size 是 .94/.96 裁后尺寸，整面排印坐标按未裁全幅还原。
    let fw = (volume.face_size.x / 0.94).max(1.);
    let fh = (volume.face_size.y / 0.96).max(1.);
    let face_unit = vec2(fw, fh);
    let sw = (fw * 0.145).max(1.);
    let spine_unit = vec2(sw, fh);
    let ink = if dark {
        Color32::from_gray(238)
    } else {
        Color32::from_rgb(33, 44, 50)
    };
    let muted = if dark {
        Color32::from_gray(168)
    } else {
        Color32::from_rgb(99, 111, 119)
    };
    let paper = if dark {
        Color32::from_gray(36)
    } else {
        Color32::from_rgb(254, 253, 248)
    };
    let spine = if dark {
        Color32::from_gray(45)
    } else {
        Color32::from_rgb(242, 240, 233)
    };
    // A hairline edge along the slanted paper and spine planes lets egui's
    // anti-aliased stroke hide the pixel stairs `Stroke::NONE` left behind.
    let edge_line = if dark {
        Color32::from_rgb(76, 68, 58).gamma_multiply(0.50)
    } else {
        Color32::from_rgb(198, 190, 172).gamma_multiply(0.9)
    };
    // 景深压暗：每退一槽 13%，把注意力压回焦点书（Gemini 建议 12–15%）。
    // 书放大后如果没有这层，两侧书会和焦点书抢视线。
    let dim = 1. - 0.13 * volume.distance.abs().min(3.);
    let paper = paper.gamma_multiply(dim);
    let spine = spine.gamma_multiply(dim);
    let edge_line = edge_line.gamma_multiply(dim);
    // 受光棱线：取代整圈 0.8px 闭合描边（闭合描边让书像贴纸）。
    // 光源在右上（depth 向量指向右上）：只描各面的"上缘 + 靠外一侧"——
    // 封面是上缘+右缘，书脊是上缘+外侧左缘；书脊右缘是封面沟槽暗线。
    let ridge_paper = paper.lerp_to_gamma(Color32::WHITE, 0.5);
    let ridge_spine = spine.lerp_to_gamma(Color32::WHITE, 0.5);
    let lit_edges = |p: &Painter, plane: Plane, right: bool, color: Color32| {
        p.line_segment(
            [plane.point(0., 0.), plane.point(1., 0.)],
            Stroke::new(0.9, color),
        );
        let u = if right { 1. } else { 0. };
        p.line_segment(
            [plane.point(u, 0.), plane.point(u, 1.)],
            Stroke::new(0.9, color),
        );
    };
    flat(p, volume.face, paper);
    lit_edges(p, volume.face, true, ridge_paper);
    let mut print = p.clone();
    print.multiply_opacity(volume.ink);
    if !hide_cover {
        if let Some(texture) = cover {
            paint_art(&print, volume.cover, face, texture, paper);
            // The cover art ends flush with the face; a soft frame keeps the
            // printed edge crisp against the paper underneath.
            let frame = volume.cover;
            polygon(
                p,
                vec![
                    frame.point(0., 0.),
                    frame.point(1., 0.),
                    frame.point(1., 1.),
                    frame.point(0., 1.),
                ],
                Color32::TRANSPARENT,
                Stroke::new(0.75, edge_line),
            );
        } else {
            flat(&print, volume.cover, ink);
            if shelf_furniture {
                let letters: String = title.chars().take(6).collect();
                let cover_text = Plane {
                    origin: volume.cover.point(0.08, 0.36),
                    horizontal: volume.face.horizontal,
                    vertical: volume.face.vertical,
                    skew: volume.face.skew,
                };
                affine_text(
                    &print,
                    cover_text,
                    vec2(fw, fh),
                    Pos2::ZERO,
                    &letters,
                    10.,
                    paper,
                    false,
                );
            }
        }
    }
    // Below ~0.72 the engraved index would render as ≈4px noise, so tiny
    // shelves swap both numbers for one quiet tick instead.
    let tiny = scale < 0.72;
    if tiny && shelf_furniture {
        let a = volume.face.point(0.08 / fw, 0.07 / fh);
        let b = volume.face.point(0.30 / fw, 0.07 / fh);
        p.line_segment([a, b], Stroke::new(1., muted.gamma_multiply(0.6)));
    } else if shelf_furniture {
        affine_text(
            &print,
            volume.face,
            face_unit,
            pos2(10., 9.),
            &format!("NO.{:03}", volume.index + 1),
            8.,
            muted,
            true,
        );
    }
    let edge = if dark {
        Color32::from_gray(60)
    } else {
        Color32::from_rgb(227, 223, 211)
    };
    gradient(
        p,
        &volume.cap,
        Vec2::X,
        edge,
        if dark { spine } else { paper },
    );
    p.add(Shape::closed_line(
        volume.cap.to_vec(),
        Stroke::new(0.4, muted.gamma_multiply(0.24)),
    ));
    // Page-edge striations only while thickness is visible: morph < 1
    // leaves the cap degenerate and the lines would smear over the cover's
    // top edge; < 1.5px of spine is noise anyway.
    if !tiny && volume.thickness > 1.5 {
        // Ultra-fine page-edge striations inside the top cap suggest the
        // stacked paper leaves instead of a blank extruded box.
        let striation = muted.gamma_multiply(if dark { 0.16 } else { 0.18 });
        let depth = volume.cap[3] - volume.cap[0];
        for f in [0.28, 0.52, 0.76] {
            let a = volume.cap[0] + (volume.cap[1] - volume.cap[0]) * f;
            p.line_segment([a + depth * 0.07, a + depth * 0.93], Stroke::new(0.4, striation));
        }
    }
    flat(p, volume.front, spine);
    lit_edges(p, volume.front, false, ridge_spine);
    // A whisper of a gutter line where the cover board meets the spine gives
    // each volume its own silhouette against the neighbour's white edge.
    p.line_segment(
        [volume.front.point(1., 0.), volume.front.point(1., 1.)],
        Stroke::new(0.9, muted.gamma_multiply(if dark { 0.30 } else { 0.42 })),
    );
    if !tiny && shelf_furniture {
        affine_text(
            &print,
            volume.front,
            spine_unit,
            pos2(2., 9.),
            &format!("{:02}", volume.index + 1),
            8.,
            muted,
            true,
        );
    }
    // 书脊竖排书名：书脊厚到能容纳一行字再画（morph 中途的窄脊上字
    // 会挤出轮廓）。
    if volume.thickness > 7. {
        let (chars, top) = spine_rows(title, fh);
        for (i, ch) in chars.iter().enumerate() {
            affine_text(
                &print,
                volume.front,
                spine_unit,
                pos2((sw - 9.) / 2., top + i as f32 * 11.),
                &ch.to_string(),
                9.,
                ink,
                false,
            );
        }
    }
    // Neighbor contact AO: a narrow dark-to-transparent strip along the
    // gutter edge of the cover face gives the board joint natural depth.
    let gutter = volume.face.sub(0., 0., 0.08, 1.);
    gradient(
        p,
        &[
            gutter.point(0., 0.),
            gutter.point(1., 0.),
            gutter.point(1., 1.),
            gutter.point(0., 1.),
        ],
        Vec2::X,
        Color32::from_black_alpha(if dark { 56 } else { 26 }),
        Color32::TRANSPARENT,
    );
    // Gentle focus dimming keeps the centered book crisp while neighbors
    // recede, scaled by how far the lane sits from the focus. P2-4 叠加一项
    // 未抬升系数：被焦点书遮住大半的邻书沉得更深，露出的一角不再读成
    // 漂浮的色块。
    let dim = if shelf_furniture {
        focus_dim(volume.distance, volume.lift, dark)
    } else {
        0.
    };
    if dim > 0.005 {
        let shade = Color32::from_black_alpha((dim * 255.).round() as u8);
        flat(p, volume.face, shade);
        flat(p, volume.front, shade);
    }
    if shelf_furniture {
        p.circle_stroke(volume.front.point(0.5, 0.94), 2.2, Stroke::new(0.6, muted));
    }
    if selected {
        p.circle_filled(
            volume.front.point(0.5, 0.94),
            3.,
            if dark {
                Color32::from_rgb(156, 199, 177)
            } else {
                Color32::from_rgb(44, 90, 70)
            },
        );
    }
}

/// 竖排书脊书名的排印：返回裁后的字符与首字基线 y（面内排印坐标，
/// 坐标系高为 `fh`）。字块垂直居中，上下各留 4pt 边距；书不够高时
/// 先截短书名（而非把字挤出书底），超窄面内整体夹在 [4, fh−14]
/// 里——此前 top 可为负且底字越过 fh，深色窄屏下书脊字掉到书底外。
fn spine_rows(title: &str, fh: f32) -> (Vec<char>, f32) {
    let chars: Vec<char> = title.chars().take(9).collect();
    let block = chars.len() as f32 * 11.;
    let budget = (fh - 8. - 14.).max(11.);
    let keep = if block <= budget { chars.len() } else { (budget / 11.).floor().max(1.) as usize };
    let chars: Vec<char> = chars.into_iter().take(keep).collect();
    let block = chars.len() as f32 * 11.;
    let top = ((fh - block - 6.) / 2.).clamp(4., (fh - block - 10.).max(4.));
    (chars, top)
}

/// 飞行封面的位姿快照：`paint_flight` 的网格插值与 R1f 所有权判定
/// （`flight_mesh_span`）共享同一份几何，不能两处复制——否则判定与
/// 实际绘制漂移，交接帧的覆盖结论不再可信。
pub struct FlightPose {
    pub depart: f32,
    pub contact: f32,
    pub roll: f32,
    pub lift: f32,
    pub arc: f32,
    pub center: Pos2,
    pub bounds: Vec2,
}

pub fn flight_pose(start: Rect, end: Rect, t: f32) -> FlightPose {
    let travel = motion::travel(t);
    let depart = motion::cubic((t - 0.02) / 0.32, 0.645, 0.045, 0.355, 1.);
    let contact = motion::cubic((t - 0.58) / 0.42, 0.645, 0.045, 0.355, 1.);
    let envelope = 1. - motion::smooth((t - 0.42) / 0.16);
    let shelf = crate::params::params().shelf.clone();
    let lift = shelf.lift_px * motion::smooth(t / 0.18) * envelope;
    let roll = -shelf.roll_rad * (t * std::f32::consts::PI).sin() * envelope;
    let arc = (shelf.arc_base + start.center().distance(end.center()) * shelf.arc_pct).min(shelf.arc_max)
        * (travel * std::f32::consts::PI).sin();
    FlightPose {
        depart,
        contact,
        roll,
        lift,
        arc,
        center: start.center().lerp(end.center(), travel) - vec2(0., arc + lift),
        bounds: start.size() + (end.size() - start.size()) * travel,
    }
}

/// 交叠收敛曲线：斜扫起步到前沿触达书左缘（Air5 竖屏实测 spread≈.246
/// 相交、15% 所有权窗口在 .287 才开）之前，把飞行姿态连续收敛到扫入
/// 副本的共享姿态。收敛完成早于所有权窗口开，窗口内 mesh 四角与副本
/// 逐点重合——fade 只是同一画面的 alpha 过渡，不存在两个位置的封面。
pub fn spread_mesh_converge(spread: f32) -> f32 {
    motion::smooth((spread / 0.12).clamp(0., 1.))
}

/// 飞行网格的显示材质尺寸（决定 UV 中心裁切，见 `cover_uv`）。
/// 与姿态同一收敛时钟：conv 到位时裁切精确等于落位卡尺寸——交叠
/// 窗口内 mesh 与扫入副本采样同一处纹理像素，「同 UV」不靠巧合。
/// conv=0 时与原 travel 插值逐点相同。
pub fn flight_face_size(from_face: Vec2, end_size: Vec2, travel: f32, conv: f32) -> Vec2 {
    from_face + (end_size - from_face) * travel.max(conv)
}

/// 飞行网格的帧级采样器：bounds/pose（多次 cubic）与 roll 三角
/// 每帧构一次——原先逐顶点重算，680+ 顶点/帧把同一份插值放大了
/// 几百倍。`paint_flight`、`flight_mesh_span` 与单测共享同一构造，
/// 几何单出处不变。
pub struct FlightFrame {
    from: Plane,
    to: Plane,
    start: Rect,
    endr: Rect,
    t: f32,
    pub travel: f32,
    pub contact: f32,
    pub lift: f32,
    pub arc: f32,
    pub center: Pos2,
    pub bounds: Vec2,
    depart: f32,
    roll_sin: f32,
    roll_cos: f32,
}

impl FlightFrame {
    pub fn new(from: Plane, to: Plane, t: f32) -> Self {
        let (start, endr) = (from.bounds(), to.bounds());
        let pose = flight_pose(start, endr, t);
        let (roll_sin, roll_cos) = pose.roll.sin_cos();
        Self {
            from,
            to,
            start,
            endr,
            t,
            travel: motion::travel(t),
            contact: pose.contact,
            lift: pose.lift,
            arc: pose.arc,
            center: pose.center,
            bounds: pose.bounds,
            depart: pose.depart,
            roll_sin,
            roll_cos,
        }
    }
    /// 网格单个顶点的屏幕位置。`end` 给共享姿态（detail_volume(card,
    /// morph).cover + spread_offset）与收敛系数 conv；conv≥1 直接落在
    /// 共享面上（浮点直通，不经过 lerp 舍入），纸深按 (1-conv) 衰减，
    /// 纸面在交接前摊平。
    pub fn vertex(&self, u: f32, v: f32, end: Option<(Plane, f32)>) -> Pos2 {
        let conv = end.map_or(0., |(_, c)| c);
        if let Some((endp, _)) = end {
            if conv >= 1. {
                return endp.point(u, v);
            }
        }
        let depth = motion::paper_depth(self.t, u, v) * (1. - conv);
        let scale = 300. / (300. - depth);
        let (uw, vw) = (0.5 + (u - 0.5) * scale, 0.5 + (v - 0.5) * scale);
        let begin_uv = (self.from.point(uw, vw) - self.start.min) / self.start.size();
        let flat = vec2(uw, vw);
        let end_uv = (self.to.point(uw, vw) - self.endr.min) / self.endr.size();
        let free = begin_uv + (flat - begin_uv) * self.depart;
        let local = (free + (end_uv - free) * self.contact - Vec2::splat(0.5)) * self.bounds;
        let (sin, cos) = (self.roll_sin, self.roll_cos);
        let flight = self.center + vec2(local.x * cos - local.y * sin, local.x * sin + local.y * cos);
        if let Some((endp, conv)) = end {
            flight + (endp.point(u, v) - flight) * conv
        } else {
            flight
        }
    }
    pub fn end_size(&self) -> Vec2 {
        self.endr.size()
    }
}

/// R1f：飞行 mesh 在当前 progress 的屏幕范围 `(min_x, max_x, min_y, max_y)`。
/// 与 `paint_flight` 共享 `FlightFrame::vertex`（travel/depart/contact/
/// lift/arc/roll/收敛单一出处），只取四角、含收敛后的纸深衰减——
/// 交叠期四角精确落在共享面上，所有权窗口与实际绘制同源。
pub fn flight_mesh_span(
    frame: &FlightFrame,
    end: Option<(Plane, f32)>,
) -> (f32, f32, f32, f32) {
    let corner = |u: f32, v: f32| frame.vertex(u, v, end);
    let pts = [corner(0., 0.), corner(1., 0.), corner(1., 1.), corner(0., 1.)];
    let (mut x0, mut x1, mut y0, mut y1) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
    for q in pts {
        x0 = x0.min(q.x);
        x1 = x1.max(q.x);
        y0 = y0.min(q.y);
        y1 = y1.max(q.y);
    }
    (x0, x1, y0, y1)
}

/// A single GPU mesh peels, flies, and settles without rasterizing frames.
/// `end`（S1-R3b）：扫入副本的共享姿态 detail_volume(card,morph).cover
/// 加 spread_offset 平移、以及收敛系数 spread_mesh_converge(spread)。
/// 收敛完成后 mesh 四角与副本逐点重合——交叠区只有一个姿态，副本在
/// band 内覆画同一张封面无双重影，飞行阴影/纸深随收敛衰减归零。
pub fn paint_flight(
    p: &Painter,
    from: Plane,
    to: Plane,
    t: f32,
    texture: &TextureHandle,
    from_face: Vec2,
    dark: bool,
    end: Option<(Plane, f32)>,
) {
    let frame = FlightFrame::new(from, to, t);
    let shelf = crate::params::params().shelf.clone();
    let conv = end.map_or(0., |(_, c)| c);
    let (lift, arc, center, bounds) = (frame.lift, frame.arc, frame.center, frame.bounds);
    // 真实封面尺寸随飞行向落位卡尺寸插值：书架端吃调用方传入的未投影
    // face_size（与 Volume.face_size 同源），不再现场从投影宽度反推。
    // 材质尺寸随收敛同步到位：travel 在 t=.58 才饱和而收敛更早完成，
    // 只按 travel 会让交叠窗口内 mesh 与副本裁切不同源——同一姿态下
    // 采的是不同比例的图，双影换个形式回来。
    let face = flight_face_size(from_face, frame.end_size(), frame.travel, conv);
    // A two-layer soft drop shadow tracks the page: it fades in on takeoff
    // and dissolves as the paper lands into its resting shadow. 交叠收敛
    // 期间 (1-conv) 把它压到零——扫入副本的地影接管，不留双阴影。
    let elevation = ((lift + arc) / 48.).clamp(0., 1.) * (1. - frame.contact * 0.7) * (1. - conv);
    if elevation > 0.001 {
        let ground = center + vec2(5., 7.) * elevation + vec2(0., (arc + lift) * 0.85);
        let radius = vec2(bounds.x * 0.55, bounds.y * 0.30) * (0.8 + 0.5 * elevation);
        let gain = if dark { 1.35 } else { 1. };
        ellipse(
            p,
            ground,
            radius * 1.4,
            Color32::from_black_alpha((elevation * 24. * gain).round() as u8),
        );
        ellipse(
            p,
            ground,
            radius,
            Color32::from_black_alpha((elevation * 42. * gain).round() as u8),
        );
    }
    let columns = shelf.columns.max(3) as u32;
    let rows = cover_rows(face);
    let mut mesh = cover_mesh(texture, face, &rows, columns, |u, v| frame.vertex(u, v, end));
    // Directional lighting from finite differences of the paper depth map:
    // ripple highlights and crease shading at zero shader cost. 纸深随
    // 收敛衰减，高光/折痕在同一时钟归零，交接帧明暗不跳。
    for (i, vertex) in mesh.vertices.iter_mut().enumerate() {
        let v = rows[i / columns as usize];
        let inset = corner_inset(face, v);
        let u = inset + (1. - 2. * inset) * (i % columns as usize) as f32 / (columns - 1) as f32;
        let depth = motion::paper_depth(t, u, v) * (1. - conv);
        let shade = (motion::paper_depth(t, u + 0.03, v + 0.03) - motion::paper_depth(t, u, v)) * (1. - conv) + depth / 28.;
        let brightness = (1. - shade * shelf.shade_gain).clamp(0.91, 1.04);
        let channel = (brightness * 255.).round().clamp(0., 255.) as u8;
        vertex.color = Color32::from_rgb(channel, channel, channel);
    }
    paint_paper_mesh(
        p,
        mesh,
        if dark {
            Color32::from_gray(36)
        } else {
            Color32::from_rgb(254, 253, 248)
        },
    );
}

/// R1 fallback: egui clips with axis-aligned `Rect`s only — the renderer
/// turns every clip into a scissor rect (egui-wgpu `ScissorRect`), so a
/// `Shape::Path` clip cannot express the reference's slanted trapezoid
/// (archive_motion.dart:338). We slice the reveal quad into horizontal
/// bands and clip each band by a `Rect`; every band's trailing edge uses
/// the conservative (unrevealed-side) boundary so the painted region is
/// always a subset of the true quad — content is never cut short.
/// With `dir = -1` the bands mirror around `rect.center().x`.
/// Minimum band count; the real count adapts so a stair step of the
/// clip edge never exceeds `SPREAD_BAND_STEP_PX` horizontally
/// (`slant / bands <= 8px`). 8 fixed bands left ~slant/8-px steps
/// visible mid-sweep.
const SPREAD_BANDS_MIN: u32 = 8;
/// Horizontal px budget for one stair step of the clip edge.
const SPREAD_BAND_STEP_PX: f32 = 8.;

/// Band count for a reveal of width `w`: at least `SPREAD_BANDS_MIN`,
/// and enough that `slant / bands <= SPREAD_BAND_STEP_PX`.
fn spread_band_count(w: f32) -> u32 {
    let slant = motion::spread_slant(w);
    SPREAD_BANDS_MIN.max((slant / SPREAD_BAND_STEP_PX).ceil() as u32)
}

/// Clip rects approximating `(0,0) -> (edge,0) -> (edge-slant,h) -> (0,h)`
/// at eased progress `p`. `dir < 0` mirrors the sweep. Union of the
/// returned rects approximates the reveal quad; empty when `p == 0`.
pub fn spread_clip(rect: Rect, p: f32, dir: f32) -> Vec<Rect> {
    let w = rect.width();
    let slant = motion::spread_slant(w);
    let edge = motion::spread_edge(w, slant, p);
    let h = rect.height().max(1.);
    let bands_n = spread_band_count(w);
    let mirror = dir < 0.;
    let mut bands = Vec::with_capacity(bands_n as usize);
    for band in 0..bands_n {
        let (top, bottom) = (
            rect.top() + h * band as f32 / bands_n as f32,
            rect.top() + h * (band + 1) as f32 / bands_n as f32,
        );
        // Conservative edge: the true boundary is `edge - slant * y/h`;
        // the smallest value inside a band sits at its lower end.
        let x_edge = edge - slant * (band + 1) as f32 / bands_n as f32;
        if x_edge <= 0. {
            continue;
        }
        let band_rect = if mirror {
            Rect::from_min_max(
                pos2(rect.right() - x_edge.min(w).max(0.), top),
                pos2(rect.right(), bottom),
            )
        } else {
            Rect::from_min_max(pos2(rect.left(), top), pos2(rect.left() + x_edge.min(w), bottom))
        };
        bands.push(band_rect.intersect(rect));
    }
    bands.retain(|b| b.width() > 0.01 && b.height() > 0.01);
    bands
}

/// 斜扫揭示前缘（保守 band 语义，含阶梯）在高度 `y` 的屏幕 x 坐标。
/// dir=+1：揭示区是前缘以左，前缘越大扫得越远；dir<0 镜像到右缘。
/// scissor band 固定在屏幕上——`spread_offset` 只平移被画内容，揭示
/// 区域不动，这里不平移任何坐标。与 `spread_clip` 同一几何出处。
pub fn spread_front(rect: Rect, p: f32, dir: f32, y: f32) -> f32 {
    let w = rect.width();
    let slant = motion::spread_slant(w);
    let edge = motion::spread_edge(w, slant, p);
    let frac = ((y - rect.top()) / rect.height().max(1.)).clamp(0., 1.);
    let bands = spread_band_count(w) as f32;
    let front = edge - slant * (frac * bands).ceil() / bands;
    if dir < 0. { rect.right() - front } else { rect.left() + front }
}

/// R1f 重叠淡出窗口：mesh 的不透明度。副本前沿开始进入书面后 mesh
/// 还在飞/落位，硬切会让轮廓瞬变、等完全覆盖再切又违反 §7（采样帧
/// 未揭示区里 mesh 还活着，ipad-s7 x546..570 实测 216≠246）。以「前
/// 沿扫过书面宽度的 15%→45%」为窗口把 mesh 连续淡到 0，反向同窗倒
/// 放；spread-mid 采样卡中心 50% 时 mesh 已归零，未揭示区=底色不受影响。
pub fn mesh_overlap_alpha(rect: Rect, p: f32, dir: f32, span: (f32, f32, f32, f32)) -> f32 {
    if p <= 0.0005 {
        return 1.;
    }
    let y = (span.2 + span.3) / 2.;
    let width = (span.1 - span.0).max(1.);
    let crossed = if dir < 0. {
        span.1 - spread_front(rect, p, dir, y)
    } else {
        spread_front(rect, p, dir, y) - span.0
    };
    let frac = (crossed / width - 0.15) / 0.30;
    1. - motion::smooth(frac.clamp(0., 1.))
}

/// Draws `draw` once per staircase clip band, shifted by the incoming-plane
/// offset. `p` is the eased spread progress (`motion::spread_progress`).
/// The caller's `painter` keeps its own clip/opacity; each band intersects
/// on top of it, so the sweep never draws outside the widget's clip.
pub fn paint_spread(
    painter: &Painter,
    rect: Rect,
    p: f32,
    dir: f32,
    draw: impl Fn(&Painter, Vec2),
) {
    let (dx, dy) = motion::spread_offset(p);
    let offset = vec2(dx, dy);
    for band in spread_clip(rect, p, dir) {
        let clipped = painter.with_clip_rect(band);
        draw(&clipped, offset);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detail_volume_grows_from_flat_card_to_solid_book() {
        // S1-R3：morph 0 平铺态裁后 cover 就是飞行落点矩形本身——
        // 逐像素同构是交接不跳的前提；书脊/页口随后向卡外鼓出。
        let card = Rect::from_min_size(pos2(100., 100.), vec2(284., 400.));
        for m in [0., 0.25, 0.5, 0.75, 1.] {
            let v = detail_volume(card, m);
            // 共边身份：书脊前缘 = face 左缘（front(1,v) ≡ face(0,v)，
            // 全 v 区间逐参数核对——装订棱在纸张最外缘，不在 crop 上。
            for vv in [0., 0.5, 1.] {
                assert!(
                    (v.front.point(1., vv) - v.face.point(0., vv)).length() < 0.01,
                    "shared hinge m={m} v={vv}"
                );
            }
            // cover 必须就是 face 的 .03/.02/.94/.96 子面：四角逐一与
            // 真实 sub() 输出对比，不接受「包含关系」级别的弱断言。
            let expect = v.face.sub(0.03, 0.02, 0.94, 0.96);
            for (u, vv) in [(0., 0.), (1., 0.), (1., 1.), (0., 1.)] {
                assert!(
                    v.cover.point(u, vv).distance(expect.point(u, vv)) < 0.001,
                    "crop corner ({u},{vv}) m={m}"
                );
            }
        }
        let flat = detail_volume(card, 0.);
        // 平铺态四角 = card 四角（axis-aligned、无书脊）。
        for (u, vv) in [(0., 0.), (1., 0.), (1., 1.), (0., 1.)] {
            let expect = pos2(card.left() + card.width() * u, card.top() + card.height() * vv);
            assert!(flat.cover.point(u, vv).distance(expect) < 0.5, "flat cover corner ({u},{vv})");
        }
        assert!(flat.face.skew.length() < 0.01, "flat face axis aligned");
        assert!(flat.thickness < 0.01, "no spine at rest");
        // 铰链线钉在 card 左缘/底边（crop(0,·) 是铰链侧）。
        assert!((flat.cover.point(0., 1.).x - card.left()).abs() < 0.5, "hinge x");
        assert!((flat.cover.point(0., 1.).y - card.bottom()).abs() < 0.5, "hinge bottom");
        // crop ⊂ face：纸张留白边框在四角内侧。
        assert!(flat.face.origin.x < flat.cover.origin.x, "paper margin left");
        // 裁切比例不随 morph 变化：face_size 即裁后宽高，全程等于 card 尺寸。
        let solid = detail_volume(card, 1.);
        for m in [0., 0.5, 1.] {
            let v = detail_volume(card, m);
            assert!((v.face_size.x - card.width()).abs() < 0.01, "constant width m={m}");
            assert!((v.face_size.y - card.height()).abs() < 0.01, "constant height m={m}");
        }
        // morph 1：单点透视远去边向视平线收拢（skew 非零），
        // 书脊真实厚度 D=.145W·sin(.24) 可见且随 morph 生长。
        assert!(solid.face.skew.length() > 1., "converging far edge");
        assert!(solid.thickness > 5., "spine visible {:?}", solid.thickness);
        let mid = detail_volume(card, 0.5);
        assert!(mid.thickness < solid.thickness && mid.thickness > 0., "morph grows thickness");
        // morph 全程几何连续：相邻步四角位移有界。
        for mstep in 0..20 {
            let a = detail_volume(card, mstep as f32 / 20.);
            let b = detail_volume(card, (mstep + 1) as f32 / 20.);
            for (u, vv) in [(0., 0.), (1., 0.), (1., 1.), (0., 1.)] {
                assert!(a.face.point(u, vv).distance(b.face.point(u, vv)) < 30., "continuous m={mstep}");
            }
        }
    }
    #[test]
    fn cover_mip_tiers_halve_until_sixty_four() {
        let image = ColorImage::filled([520, 700], Color32::WHITE);
        let tiers = cover_mip_tiers(&image);
        assert_eq!(tiers.len(), 4, "520x700 -> 260x350 -> 130x175 -> 65x87");
        assert_eq!(tiers[3].size, [65, 87]);
        // A small cover never produces a degenerate tier.
        let small = cover_mip_tiers(&ColorImage::filled([130, 180], Color32::WHITE));
        assert_eq!(small.len(), 2);
    }
    #[test]
    fn extract_aura_tracks_vibrant_cover_color() {
        let crimson = ColorImage::filled([64, 64], Color32::from_rgb(190, 28, 36));
        let [r, g, b] = extract_aura(&crimson);
        assert!(r > g && r > b, "crimson aura {r},{g},{b}");
    }
    #[test]
    fn extract_aura_boosts_dark_covers_without_losing_hue() {
        let blue = ColorImage::filled([64, 64], Color32::from_rgb(18, 30, 84));
        let [r, g, b] = extract_aura(&blue);
        let peak = r.max(g).max(b);
        assert!(peak >= 170, "boosted peak {peak}");
        assert!(b > r && b > g, "blue aura {r},{g},{b}");
    }
    #[test]
    fn halve_averages_premultiplied_and_stops_bleed() {
        // Top-left 2x2 block mixes opaque and transparent texels: it must
        // average to half-strength red, not a dark smear.
        let mut image = ColorImage::filled([4, 4], Color32::RED);
        for y in 0..2 {
            image.pixels[y * 4] = Color32::TRANSPARENT;
        }
        let down = halve(&image);
        assert_eq!(down.size, [2, 2]);
        let mixed = down.pixels[0];
        assert!((mixed.a() as i32 - 128).abs() <= 1, "alpha {}", mixed.a());
        assert!((mixed.r() as i32 - 255).abs() <= 2, "premult: red stays {}", mixed.r());
        assert!(mixed.g() <= 2);
        let opaque = down.pixels[1];
        assert_eq!(opaque, Color32::RED);
    }
    #[test]
    fn mip_pick_follows_the_projected_footprint() {
        let ctx = Context::default();
        let image = ColorImage::filled([512, 700], Color32::WHITE);
        let mips = CoverMips::upload(&ctx, "cover-t", &image);
        assert_eq!(mips.levels.len(), 4);
        let face = vec2(200., 300.);
        // Huge footprint: base art stays.
        assert!(std::ptr::eq(
            mips.pick(Plane::rect(Rect::from_min_size(Pos2::ZERO, vec2(400., 600.))), face, 1.),
            &mips.levels[0]
        ));
        // ~70x90pt oblique face on a 512x700 cover drops at least two tiers.
        let plane = Plane::rect(Rect::from_min_size(Pos2::ZERO, vec2(70., 90.)));
        let picked = mips.pick(plane, face, 1.);
        assert!(picked.size()[0] <= 256, "picked {:?}", picked.size());
        assert!(picked.size()[0] >= 65);
        assert!(std::ptr::eq(
            cover_pick(Some(&mips), None, plane, face, 1.).unwrap(),
            picked
        ));
    }
    #[test]
    fn thousand_books_have_bounded_geometry_and_exact_hit_planes() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(520., 450.));
        for f in [0., 999.9, 1000., -0.1, -1000.] {
            let volumes = geometry_wide(rect, 1000, f, 1., false);
            assert!(volumes.len() < 45);
            let selected = volumes.iter().find(|v| v.lane == f.round() as i32).unwrap();
            assert_eq!(selected.index, (f.round() as i32).rem_euclid(1000) as usize);
            assert!(selected.cover.contains(selected.cover.point(0.5, 0.5)));
        }
    }
    #[test]
    fn small_collections_show_each_book_once_at_rest_and_crossfade_the_wrap() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(740., 560.));
        for count in 2..=9 {
            for focus in [-3., -1., 0., 1., count as f32 + 1.] {
                let volumes = geometry_wide(rect, count, focus, 1., false);
                assert_eq!(volumes.len(), count);
                let identities: std::collections::HashSet<_> =
                    volumes.iter().map(|v| v.index).collect();
                assert_eq!(identities.len(), count);
                assert!(volumes.iter().all(|v| v.opacity == 1.));
            }
            for focus in [-2.8, -0.6, 0.1, 0.8, count as f32 + 0.7] {
                let volumes = geometry_wide(rect, count, focus, 1., false);
                assert_eq!(volumes.len(), count + 1);
                for index in 0..count {
                    let opacity: f32 = volumes
                        .iter()
                        .filter(|v| v.index == index)
                        .map(|v| v.opacity)
                        .sum();
                    assert!((opacity - 1.).abs() < 0.0001);
                }
                let selected = volumes
                    .iter()
                    .find(|v| v.lane == focus.round() as i32)
                    .unwrap();
                assert_eq!(
                    selected.index,
                    (focus.round() as i32).rem_euclid(count as i32) as usize
                );
                assert!(selected.contains(selected.cover.point(0.5, 0.5)));
            }
        }
    }
    #[test]
    fn small_collection_geometry_is_continuous_at_selection_and_wrap_boundaries() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(740., 560.));
        for count in 2..=9 {
            for seam in [-1., -0.5, 0., 0.5, 1., count as f32] {
                let before = geometry_wide(rect, count, seam - 0.0001, 1., false);
                let after = geometry_wide(rect, count, seam + 0.0001, 1., false);
                for old in &before {
                    if let Some(new) = after.iter().find(|v| v.lane == old.lane) {
                        assert_eq!(old.index, new.index);
                        for (a, b) in [
                            (old.front.origin, new.front.origin),
                            (old.cover.point(0.5, 0.5), new.cover.point(0.5, 0.5)),
                        ] {
                            assert!(
                                a.distance(b) < 0.1,
                                "count={count}, seam={seam}, lane={}",
                                old.lane
                            );
                        }
                        assert!((old.opacity - new.opacity).abs() < 0.001);
                    } else {
                        assert!(old.opacity < 0.001);
                    }
                }
                for new in &after {
                    if !before.iter().any(|v| v.lane == new.lane) {
                        assert!(new.opacity < 0.001);
                    }
                }
            }
        }
    }
    #[test]
    fn volumes_expose_lift_distance_and_cover_corners_stay_inside_the_crop() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(740., 560.));
        let volumes = geometry_wide(rect, 9, 2., 1., false);
        for volume in &volumes {
            assert!((0. ..=1.).contains(&volume.lift));
            assert!((volume.distance - (volume.lane as f32 - 2.)).abs() < 0.0001);
            if volume.distance.abs() >= 1.48 {
                assert_eq!(volume.lift, 0.);
            }
        }
        let peak = volumes.iter().map(|v| v.lift).fold(0.0_f32, f32::max);
        assert!((peak - 1.).abs() < 0.001);
        let face = vec2(118., 166.);
        assert_eq!(corner_inset(face, 0.5), 0.);
        assert_eq!(corner_inset(face, 0.03), corner_inset(face, 0.97));
        assert!((0. ..0.5).contains(&corner_inset(face, 0.)));
    }

    #[test]
    fn spread_clip_bands_cover_exactly_the_reveal_quad() {
        let rect = Rect::from_min_size(pos2(50., 20.), vec2(400., 600.));
        assert!(spread_clip(rect, 0., 1.).is_empty(), "p=0 must hide all");
        let full = spread_clip(rect, 1., 1.);
        let area: f32 = full.iter().map(|b| b.width() * b.height()).sum();
        assert!(
            (area - rect.width() * rect.height()).abs() < 1.,
            "p=1 must cover the whole plane, got {area}"
        );
        // Monotonic sweep: union area grows with p and never exceeds the
        // true trapezoid area by more than one band step of slant.
        let mut prev = -1.;
        for i in 0..=20 {
            let p = i as f32 / 20.;
            let bands = spread_clip(rect, p, 1.);
            let covered: f32 = bands.iter().map(|b| b.width() * b.height()).sum();
            assert!(covered >= prev - 0.01, "area shrunk at p={p}");
            prev = covered;
            // Bands tile the rect vertically; touching edges report
            // intersects()=true in epaint, so assert near-zero overlap
            // area instead.
            for pair in bands.windows(2) {
                let overlap = pair[0].intersect(pair[1]);
                assert!(
                    overlap.width() * overlap.height() < 0.01,
                    "bands overlap at p={p}: {:?} vs {:?}",
                    pair[0],
                    pair[1]
                );
            }
            for band in &bands {
                assert!(rect.contains_rect(*band));
            }
        }
    }

    #[test]
    fn spread_clip_step_stays_conservative_and_within_budget() {
        // Adaptive count: enough bands that the stair step never exceeds
        // 8px of horizontal travel, and never fewer than the old fixed 8.
        let slant = motion::spread_slant(1024.);
        let n = spread_band_count(1024.);
        assert!(n >= SPREAD_BANDS_MIN);
        if slant > 0. {
            assert!((slant / n as f32) <= SPREAD_BAND_STEP_PX, "step too coarse");
        }
        // Conservative coverage: every band's drawn right edge must sit
        // inside the true slanted boundary `edge - slant * y/h` — the
        // union never reveals more than the reference quad (no overdraw),
        // and adjacent bands abut so no pixel rows are missed.
        let rect = Rect::from_min_size(pos2(0., 0.), vec2(1024., 900.));
        for i in 1..=10 {
            let p = i as f32 / 10.;
            let edge = motion::spread_edge(rect.width(), slant, p);
            let bands = spread_clip(rect, p, 1.);
            // Bands whose whole step still sits left of the leading edge
            // are dropped (`x_edge <= 0`); count the expected survivors.
            let expected = (0..n)
                .filter(|b| edge - slant * (*b + 1) as f32 / n as f32 > 0.01)
                .count();
            assert_eq!(bands.len(), expected, "band count at p={p}");
            for band in &bands {
                // True boundary at the band's bottom (smallest x inside).
                let true_x = edge - slant * (band.bottom() / rect.height());
                let drawn_x = band.right() - rect.left();
                assert!(
                    drawn_x <= true_x + 0.02,
                    "band overdraws slant at p={p}: drawn={drawn_x} true={true_x}"
                );
            }
        }
    }

    #[test]
    fn spread_clip_dir_minus_one_mirrors_around_center() {
        let rect = Rect::from_min_size(pos2(50., 20.), vec2(400., 600.));
        for i in 1..=10 {
            let p = i as f32 / 10.;
            let left = spread_clip(rect, p, 1.);
            let right = spread_clip(rect, p, -1.);
            // dir=-1 produces the mirror image of dir=+1 around x=w/2:
            // each mirrored band b satisfies b.right = rect.right - a.left
            // and b.left = rect.right - a.right for the matching band a.
            let l_area: f32 = left.iter().map(|b| b.width() * b.height()).sum();
            let r_area: f32 = right.iter().map(|b| b.width() * b.height()).sum();
            // Areas are equal in exact math; f32 cancellation in the
            // mirrored edge formula grows with band count, so allow a bit
            // more than one band-step of absolute error.
            assert!((l_area - r_area).abs() < 0.05, "areas differ at p={p}: {l_area} vs {r_area}");
            let left_from_right: Vec<Rect> = right
                .iter()
                .map(|b| {
                    Rect::from_min_max(
                        pos2(rect.right() - b.right() + rect.left(), b.top()),
                        pos2(rect.right() - b.left() + rect.left(), b.bottom()),
                    )
                })
                .collect();
            assert_eq!(left.len(), left_from_right.len());
            for (a, m) in left.iter().zip(left_from_right.iter()) {
                assert!((a.left() - m.left()).abs() < 0.01, "left edge at p={p}");
                assert!((a.right() - m.right()).abs() < 0.01, "right edge at p={p}");
            }
        }
    }

    #[test]
    fn edge_fade_softens_only_the_edge_bands() {
        let area = Rect::from_min_size(Pos2::ZERO, vec2(1000., 400.));
        // Fully interior book: fade 1.
        let mid = Rect::from_min_size(pos2(400., 0.), vec2(200., 300.));
        assert_eq!(edge_fade(mid, area), 1.);
        // Book half-fading on the left: inner (right) edge 24pt inside
        // the 48pt band -> smooth(0.5) = 0.5.
        let left = Rect::from_min_size(pos2(-76., 0.), vec2(100., 300.));
        assert!((edge_fade(left, area) - 0.5).abs() < 0.01, "left edge");
        // Mirror on the right edge.
        let right = Rect::from_min_size(pos2(976., 0.), vec2(100., 300.));
        assert!((edge_fade(right, area) - 0.5).abs() < 0.01, "right edge");
        // Fully off-screen left: fade 0.
        let gone = Rect::from_min_size(pos2(-120., 0.), vec2(100., 300.));
        assert_eq!(edge_fade(gone, area), 0.);
        // Narrow book (w=40 < 2*band): band clamps to half the book width,
        // so alpha only starts dropping once half the book is off-screen —
        // inner edge at 21pt is outside the 20pt band -> still 1.
        let narrow = Rect::from_min_size(pos2(-19., 0.), vec2(40., 300.));
        assert_eq!(edge_fade(narrow, area), 1., "half width in = no fade");
        // Exactly half out touches the band boundary; strictly more than
        // half out must already dim.
        let narrow_half = Rect::from_min_size(pos2(-21., 0.), vec2(40., 300.));
        assert!(
            edge_fade(narrow_half, area) < 1.,
            "more than half out = fading"
        );
    }

    #[test]
    fn edge_fade_skips_the_focus_lane() {
        // Narrow stage pushes lanes ±1 near the screen edge; the focus
        // volume itself must keep fade 1 while a neighbour may soften.
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(300., 400.));
        let volumes = geometry_wide(rect, 20, 0., 1., false);
        for v in &volumes {
            if v.distance.abs() <= 0.5 {
                assert_eq!(v.fade, 1., "focus lane {} never fades", v.lane);
            }
            assert!((0. ..=1.).contains(&v.fade));
        }
        // The two outermost lanes straddle the screen edges and must be
        // strictly softer than the centre.
        assert!(
            volumes.iter().any(|v| v.fade < 1.),
            "edge lanes expected to soften on a 300pt stage"
        );
    }



    // R1c 暂留：旧 depth_squeeze 测试随 helper 一并保留，下一段同删。
    #[test]
    fn depth_squeeze_hits_the_spec_anchors() {
        // STATE.md 规格第 3 条：焦点槽 1.0，±1 ≈ 0.82，±2 ≈ 0.70，
        // ±3 及以外压在基线 0.65（真实厚度的 0.6–0.7，永不更薄）。
        assert_eq!(depth_squeeze(0.), 1.);
        assert!((depth_squeeze(1.) - 0.82).abs() < 1e-6);
        assert!((depth_squeeze(-2.) - 0.70).abs() < 1e-6);
        assert!((depth_squeeze(3.) - 0.65).abs() < 1e-6);
        assert_eq!(depth_squeeze(7.), 0.65, "far lanes floor at baseline");
        // 连续性：相邻采样单调递减且无跳变。
        let mut prev = depth_squeeze(0.);
        for i in 1..=400 {
            let s = depth_squeeze(i as f32 * 0.02);
            assert!(s <= prev && s >= 0.65, "monotone, floored at {i}");
            prev = s;
        }
    }

    // ===== S1-R1a · Plane 双线性/凸四边形命中边界测试 =====

    #[test]
    fn plane_from_corners_round_trips_and_sub_stays_bilinear() {
        // 四角透视梯形（参考 draw3DBook 的封面片）：h/v/skew 逆推后
        // point 必须逐角精确回到原顶点。
        let c00 = pos2(300., 200.);
        let c10 = pos2(420., 218.);
        let c11 = pos2(420., 452.);
        let c01 = pos2(300., 430.);
        let plane = Plane::from_corners(c00, c10, c11, c01);
        for (u, v, want) in [
            (0., 0., c00),
            (1., 0., c10),
            (1., 1., c11),
            (0., 1., c01),
        ] {
            let got = plane.point(u, v);
            assert!(got.distance(want) < 0.01, "({u},{v}) -> {got:?} want {want:?}");
        }
        assert!(plane.skew.y > 1., "skew carries the perspective slack: {:?}", plane.skew);
        // sub(l,t,w,h) 的采样 == 母面片在 (l+w·u, t+h·v) 处的点：
        // 子片仍是同一双线性曲面的一部分，接缝处不裂。
        let sub = plane.sub(0.03, 0.02, 0.94, 0.96);
        for (u, v) in [(0., 0.), (1., 0.), (1., 1.), (0., 1.), (0.5, 0.5), (0.25, 0.75)] {
            let on_sub = sub.point(u, v);
            let on_parent = plane.point(0.03 + 0.94 * u, 0.02 + 0.96 * v);
            assert!(
                on_sub.distance(on_parent) < 0.02,
                "sub({u},{v}): {on_sub:?} vs parent {on_parent:?}"
            );
        }
        // affine 平面 sub 退化为旧公式（skew=0 平行四边形）。
        let flat = Plane::rect(Rect::from_min_size(pos2(10., 20.), vec2(100., 200.)));
        let s = flat.sub(0.1, 0.2, 0.5, 0.4);
        assert!((s.point(0., 0.).x - 20.).abs() < 0.01);
        assert!((s.point(0., 0.).y - 60.).abs() < 0.01);
        assert!(s.skew.length() < 0.001);
    }

    #[test]
    fn skewed_hit_is_convex_and_degenerate_faces_never_hit() {
        // 透视梯形：上边在 x=150 处 y≈107.5，下边 y≈312.5。
        let plane = Plane::from_corners(
            pos2(100., 100.),
            pos2(200., 115.),
            pos2(200., 305.),
            pos2(100., 320.),
        );
        assert!(plane.contains(plane.point(0.5, 0.5)));
        assert!(plane.contains(pos2(150., 205.)));
        assert!(plane.contains(pos2(150., 110.)), "inside below the slanted top");
        assert!(!plane.contains(pos2(150., 105.)), "above the slanted top edge");
        assert!(!plane.contains(pos2(150., 315.)), "below the slanted bottom edge");
        assert!(!plane.contains(pos2(95., 205.)), "left of the quad");
        assert!(!plane.contains(pos2(202., 205.)), "right of the quad");
        // 退化面：投影压扁到近零面积的薄片不可命中。
        let sliver = Plane::from_corners(
            pos2(0., 100.),
            pos2(100., 100.),
            pos2(100., 100.001),
            pos2(0., 100.001),
        );
        assert!(!sliver.contains(pos2(50., 100.0005)), "degenerate sliver must not hit");
        let dot = Plane::from_corners(pos2(5., 5.), pos2(5., 5.), pos2(5., 5.), pos2(5., 5.));
        assert!(!dot.contains(pos2(5., 5.)));
        // 凹面反例（评审给出）：右下角折进内部的 dart——四条点边叉积
        // 可以全同号，但顶点转向翻转，必须不命中凹腔内的点。
        let dart = Plane::from_corners(pos2(0., 0.), pos2(4., 0.), pos2(1., 1.), pos2(0., 4.));
        assert!(!dart.contains(pos2(0.5, 0.5)), "concave dart cavity must not hit");
        assert!(!dart.contains(pos2(0.9, 0.9)));
        // 折叠面（顶点顺序绕回自身）同样拒绝。
        let bowtie = Plane::from_corners(pos2(0., 0.), pos2(4., 4.), pos2(0., 4.), pos2(4., 0.));
        assert!(!bowtie.contains(pos2(2., 2.)), "self-intersecting quad must not hit");
        // 短边退化：有一条边近零长的面不可命中。
        let stub = Plane::from_corners(pos2(0., 0.), pos2(0.005, 0.), pos2(4., 4.), pos2(0., 4.));
        assert!(!stub.contains(pos2(1., 2.)), "near-zero edge must not hit");
    }

    #[test]
    fn affine_hit_is_unchanged_for_zero_skew_planes() {
        // skew=0 的既有仿射路径行为不变：矩形内命中、外不命中。
        let rect = Plane::rect(Rect::from_min_size(pos2(10., 10.), vec2(100., 50.)));
        assert!(rect.contains(pos2(60., 35.)));
        assert!(!rect.contains(pos2(120., 35.)));
        // 斜轴测的 affine 封面（skew 为零、轴不正交）保持线性反解命中。
        let oblique = Plane {
            origin: pos2(0., 0.),
            horizontal: vec2(66., -30.),
            vertical: vec2(0., 100.),
            skew: Vec2::ZERO,
        };
        assert!(oblique.contains(oblique.point(0.5, 0.5)));
        assert!(!oblique.contains(pos2(-20., -20.)));
    }

    #[test]
    fn geometry_volumes_carry_perspective_faces_and_cropped_face_size() {
        // R1c 接线不变量：geometry 产出的面片带真透视 skew、face_size
        // 是 .94/.96 裁后未投影尺寸，封面框与 face 子分数坐标一致。
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(740., 560.));
        let volumes = geometry_wide(rect, 9, 2., 1., false);
        for v in &volumes {
            let aspect = v.face_size.x / v.face_size.y;
            assert!(
                (aspect - (118. * 0.94) / (166. * 0.96)).abs() < 0.001,
                "lane {} aspect {aspect}",
                v.lane
            );
            for (u, vv) in [(0., 0.), (1., 1.), (0.4, 0.6)] {
                let on_cover = v.cover.point(u, vv);
                let on_face = v.face.point(0.03 + 0.94 * u, 0.02 + 0.96 * vv);
                assert!(on_cover.distance(on_face) < 0.02, "lane {} cover/face seam", v.lane);
            }
            assert!(v.face.contains(v.face.point(0.5, 0.5)), "lane {} hit", v.lane);
        }
        // 侧转书（weight 低的槽位）封面片带 skew——透视非仿射。
        assert!(
            volumes.iter().any(|v| v.face.skew.length() > 0.5),
            "side faces carry perspective skew"
        );
    }
    // ===== S1-R1b · 透视投影 helper 针对性测试 =====

    fn probe_book(distance: f32) -> (Stage, PerspectiveBook) {
        let area = Rect::from_min_size(Pos2::ZERO, vec2(820., 830.));
        let s = shelf_scale(area);
        let stage = shelf_stage(area, s);
        let weight = motion::weight(distance);
        let book = perspective_volume(&stage, area.center().x, s, distance, weight, Vec2::ZERO);
        (stage, book)
    }

    #[test]
    fn perspective_corners_share_edges_and_cover_insets_match_spec() {
        // 三面共边：cap 铰链/前缘/后角 == front/face 的共享顶角；
        // 封面框与 face.sub(.03,.02,.94,.96) 的映射分数一致。
        let (_stage, book) = probe_book(1.);
        assert!(book.cap[1].distance(book.front.point(1., 0.)) < 0.01, "hinge shared");
        assert!(book.cap[2].distance(book.face.point(1., 0.)) < 0.01, "fore shared");
        assert!(book.cap[0].distance(book.front.point(0., 0.)) < 0.01, "back shared");
        for (u, v) in [(0., 0.), (1., 1.), (0.4, 0.6)] {
            let on_cover = book.cover.point(u, v);
            let on_face = book.face.point(0.03 + 0.94 * u, 0.02 + 0.96 * v);
            assert!(on_cover.distance(on_face) < 0.02, "cover/face seam");
        }
        // 侧书面片带 skew（真透视非仿射），凸四边形命中成立。
        assert!(book.face.skew.length() > 0.5, "perspective skew");
        assert!(book.face.contains(book.face.point(0.5, 0.5)));
        assert!(book.front.contains(book.front.point(0.5, 0.5)));
        // 正确四角 cap 命中：凸形内中点命中，书外不命中。
        let cap_plane = Plane::from_corners(book.cap[0], book.cap[1], book.cap[2], book.cap[3]);
        assert!(cap_plane.contains(cap_plane.point(0.5, 0.5)), "cap mid hits");
    }

    #[test]
    fn yaw_scale_and_face_size_follow_the_weight_curve() {
        // 焦点(weight≈1)近正面、放大 3%、抬升；远槽(weight→0)侧转露脊、
        // 压到 84%——face_size 是 .94/.96 裁后的未投影尺寸。
        let (_s, focus_book) = probe_book(0.);
        let (_s2, side_book) = probe_book(1.);
        let (_s3, far_book) = probe_book(4.);
        assert!(focus_book.height > side_book.height, "focus is the tallest");
        assert!(
            (focus_book.height / side_book.height - 1.03 / 0.94).abs() < 0.35,
            "k ratio focus vs ±1"
        );
        // 抬升随 weight：焦点铰链底角明显高于远槽（lift 16s·weight）。
        let focus_bottom = focus_book.face.point(0., 1.).y;
        let far_bottom = far_book.face.point(0., 1.).y;
        assert!(focus_bottom < far_bottom - 8., "focus lifted above far lanes");
        assert!(
            side_book.thickness > focus_book.thickness * 1.5,
            "side spine widens {} vs {}",
            side_book.thickness,
            focus_book.thickness
        );
        let aspect = focus_book.face_size.x / focus_book.face_size.y;
        assert!((aspect - (118. * 0.94) / (166. * 0.96)).abs() < 0.001, "cropped aspect");
    }

    #[test]
    fn perspective_is_continuous_across_half_lane_and_proportional_to_step() {
        // （yaw 默认值钉死：变体裁决只改 params 文件，不动常量。）
        let sp = crate::params::Params::default().shelf.clone();
        assert!((sp.yaw_side - 0.88).abs() < 1e-6 && (sp.yaw_focus - 0.19).abs() < 1e-6,
            "default yaw preserves the .88/.19 constants");
        // 留证：0.002 槽步长下顶点位移可达 0.3–0.54pt（pitch 主导 + 权重
        // 曲线放大），但步长减半位移同比减半——数学连续非跳变；
        // 60fps 拖动每帧位移 <1pt。帧级画面复查属录制轮。
        let delta = |seam: f32, eps: f32| {
            // lane=1 在 focus=seam±eps 下的 distance 构造。
            let a = probe_book(1. - (seam - eps)).1;
            let b = probe_book(1. - (seam + eps)).1;
            [(0., 0.), (1., 0.), (1., 1.), (0., 1.)]
                .iter()
                .map(|c| a.face.point(c.0, c.1).distance(b.face.point(c.0, c.1)))
                .fold(0.0_f32, f32::max)
                .max(a.cap[2].distance(b.cap[2]))
        };
        for seam in [-1.5, -0.5, 0.5, 1.5] {
            let coarse = delta(seam, 0.001);
            let fine = delta(seam, 0.0005);
            assert!(coarse < 1.0, "seam {seam} coarse {coarse}");
            assert!(
                fine < coarse * 0.6,
                "seam {seam}: not proportional ({coarse} vs {fine}) — true discontinuity"
            );
        }
    }

    #[test]
    fn air5_stage_fits_five_books_side_by_side() {
        // Air 5 竖屏书架档（820 宽）：槽距×4 + 焦点书 footprint 放得下
        // 五本（±2 槽心仍在舞台内），焦点 footprint 不超出屏宽一半。
        let area = Rect::from_min_size(Pos2::ZERO, vec2(820., 830.));
        let s = shelf_scale(area);
        let stage = shelf_stage(area, s);
        let axis = area.center().x;
        for lane in [-2., -1., 0., 1., 2.] {
            let weight = motion::weight(lane);
            let book = perspective_volume(&stage, axis, s, lane, weight, Vec2::ZERO);
            let b = book.face.bounds().union(book.front.bounds());
            assert!(
                b.max.x > area.left() && b.min.x < area.right(),
                "lane {lane} entirely off stage: {b:?}"
            );
        }
        let focus = perspective_volume(&stage, axis, s, 0., 1., Vec2::ZERO);
        let fb = focus.face.bounds().union(focus.front.bounds());
        assert!(fb.left() >= area.left() - 1., "focus left {fb:?}");
        assert!(fb.right() <= area.right() + 1., "focus right {fb:?}");
        assert!(fb.bottom() <= area.bottom() + 1., "focus bottom {fb:?}");
        assert!(fb.top() >= area.top() - 1., "focus top {fb:?}");
        assert!(focus.face.horizontal.length() > focus.thickness * 3., "upright focus");
        // 地板线：静置远书的铰链底角（最近边）贴 floor+offset；书脊
        // 后角因透视收缩抬离地板，是接地的正常现象不是悬浮。
        let far = perspective_volume(&stage, axis, s, 4., 0., Vec2::ZERO);
        assert!(
            (far.front.point(1., 1.).y - (stage.floor + (3.2f32 * 4.).min(10.) * s)).abs() < 0.5,
            "resting bottom on floor"
        );
        assert!(
            far.front.point(0., 1.).y < far.front.point(1., 1.).y,
            "back bottom recedes upward"
        );
    }

    #[test]
    fn focus_dim_regresses_distance_and_scales_for_night() {
        // 昼/夜压暗不变量：焦点近零、随槽距递增、未抬升加深、夜间 ×1.45。
        assert!(focus_dim(0., 1., false) < 0.001, "lifted focus nearly clear");
        assert!(focus_dim(0., 0., false) > focus_dim(0., 1., false), "resting dims more");
        assert!(focus_dim(1., 0., false) > focus_dim(0.5, 0., false), "grows with distance");
        assert!((focus_dim(1., 0.5, true) / focus_dim(1., 0.5, false) - 1.45).abs() < 0.001);
        assert!((focus_dim(3., 0., false) - focus_dim(1.5, 0., false)).abs() < 0.001);
    }

    #[test]
    fn spine_rows_center_and_stay_inside_the_face() {
        // 宽裕面：垂直居中（带原视觉 −3 上偏），整串字都在面内。
        let (chars, top) = spine_rows("九个字的测试名一二", 160.);
        assert_eq!(chars.len(), 9);
        assert!(top >= 4., "top inside face");
        assert!(top + chars.len() as f32 * 11. <= 160. - 10., "last glyph inside face");
        // 窄矮书（窄屏小书 fh 变小）：截短而不溢出。
        let (chars, top) = spine_rows("一二三四五六七八九", 90.);
        assert!(chars.len() < 9, "truncated before overflowing: {}", chars.len());
        assert!(top >= 4.);
        assert!(top + chars.len() as f32 * 11. <= 90. - 10. + 0.5, "block inside face");
        // 极矮面：至少一字、不为负、不出面。
        let (chars, top) = spine_rows("长标题", 20.);
        assert!(chars.len() >= 1 && top >= 4. - 0.001);
        assert!(top + chars.len() as f32 * 11. <= 20. + 1., "tiny face clamped");
    }

    #[test]
    fn mesh_overlap_alpha_respects_the_overlap_window() {
        // R1f 窗口钉：p=0 时 mesh 全显；副本未进入书面（crossed<15%宽）
        // 仍全显；扫到书面 45% 宽后归零；中段单调过渡。spread-mid 的
        // 采样点是卡中心 50%——越过窗口上限，mesh 必已淡出，§7 不受影响。
        let rect = Rect::from_min_size(pos2(0., 24.), vec2(820., 1136.));
        let span = (240., 538., 230., 680.);
        assert!((mesh_overlap_alpha(rect, 0., 1., span) - 1.).abs() < 1e-6);
        let alpha_at = |p: f32| mesh_overlap_alpha(rect, p, 1., span);
        let first_faded = (1..=100)
            .map(|i| i as f32 / 100.)
            .find(|&p| alpha_at(p) < 0.999)
            .expect("alpha never drops");
        let first_zero = (1..=100)
            .map(|i| i as f32 / 100.)
            .find(|&p| alpha_at(p) < 0.001)
            .expect("alpha never reaches zero");
        assert!(first_faded < first_zero, "monotone fade window {first_faded}..{first_zero}");
        // 窗口宽度量级：前沿跨越书面宽 30% 对应 ~0.1 的 p 区间（不苛求
        // 精确端点，防呆挡住「立即隐藏」或「永不隐藏」回归）。
        assert!(first_zero - first_faded > 0.01 && first_zero - first_faded < 0.5);
        // 反向同一窗口倒放：dir=-1 时 p 越小副本越满，alpha 越小。
        assert!(mesh_overlap_alpha(rect, 1., -1., span) < 0.001);
        assert!(mesh_overlap_alpha(rect, 0.05, -1., span) > 0.999);
    }

    #[test]
    fn flight_mesh_converges_to_shared_spread_pose_before_ownership_window() {
        // S1-R3b：交叠期 mesh 与扫入副本必须同一姿态——否则同一本书
        // 两个位置两份阴影（A 档 frame-0124 双影，20pt 级差）。用真实
        // 走线重建共享面：detail_volume(card, smooth(spread)).cover +
        // spread_offset，收敛系数 spread_mesh_converge(spread)。
        let card = Rect::from_min_size(pos2(262.5, 200.), vec2(295., 415.));
        let end0 = detail_volume(card, 0.).cover;
        // 书架端起点随意取一个斜面：只需确认收敛抹平任意出发姿态。
        let volumes = geometry_wide(Rect::from_min_size(Pos2::ZERO, vec2(820., 1180.)), 5, 2., 1., false);
        let from = volumes[2].cover;
        for spread in [0.12, 0.2, 0.287, 0.5, 0.9] {
            // spread .12 收敛即完成；窗口开（.287）及之后必然同构。
            let morph = crate::motion::smooth(spread);
            let (dx, dy) = crate::motion::spread_offset(spread);
            let quad = detail_volume(card, morph).cover.translate(vec2(dx, dy));
            let conv = spread_mesh_converge(spread);
            let end = Some((quad, conv));
            // 反解 progress：spread_progress 在窗口区间单调，用 t 近似
            // 覆盖飞行末段（t .5/.7/.9 三个采样足够代表交叠期）。帧级
            // 采样器每帧构一次，与绘制路径同一构造方式。
            for t in [0.5, 0.7, 0.9] {
                let frame = FlightFrame::new(from, end0, t);
                for (u, v) in [(0., 0.), (1., 0.), (1., 1.), (0., 1.), (0.5, 0.3)] {
                    let mesh_pt = frame.vertex(u, v, end);
                    let shared = quad.point(u, v);
                    assert!(
                        mesh_pt.distance(shared) < 0.001,
                        "corner ({u},{v}) spread={spread} t={t} diverges by {}",
                        mesh_pt.distance(shared)
                    );
                }
            }
        }
        // conv=0 时保持原飞行插值：首帧四角不得落在共享面上（非平凡性，
        // 防止「恒等直通」让上面的断言失去意义）。
        let spread = 0.001;
        let morph = crate::motion::smooth(spread);
        let (dx, dy) = crate::motion::spread_offset(spread);
        let quad = detail_volume(card, morph).cover.translate(vec2(dx, dy));
        let conv = spread_mesh_converge(spread);
        assert!(conv < 0.01, "convergence must be ~0 before sweep starts");
        let mesh_pt = FlightFrame::new(from, end0, 0.5).vertex(0.5, 0.5, Some((quad, conv)));
        assert!(
            mesh_pt.distance(quad.point(0.5, 0.5)) > 2.,
            "unconverged mesh should still be mid-flight"
        );
        // 材质尺寸同一收敛时钟：conv=1 时裁切精确等于落位卡尺寸（detail
        // 副本的 face_size 恒为 card 尺寸，detail_volume 单测已钉），
        // conv=0 回到原 travel 插值。
        let card_size = card.size();
        let shelf_face = volumes[2].face_size;
        let exact = flight_face_size(shelf_face, card_size, 0.4, 1.);
        assert!((exact.x - card_size.x).abs() < 1e-4 && (exact.y - card_size.y).abs() < 1e-4,
            "converged material size must equal landing card");
        let free = flight_face_size(shelf_face, card_size, 0.4, 0.);
        let legacy = shelf_face + (card_size - shelf_face) * 0.4;
        assert!((free - legacy).length() < 1e-4, "unconverged material size follows travel");
    }

    #[test]
    fn foot_quad_uses_real_bottom_edges_and_stays_bounded() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(820., 1180.));
        let volumes = geometry_wide(rect, 5, 2., 1., false);
        assert!(volumes.len() >= 3, "need focus and neighbours");
        for v in &volumes {
            let q = foot_quad(v);
            // 共边身份：铰链底角 = front(1,1) ≡ face(0,1)，书脊后底角 = front(0,1)。
            assert!((v.front.point(1., 1.) - v.face.point(0., 1.)).length() < 0.01, "shared hinge edge");
            assert!((q[0] - v.front.point(1., 1.)).length() < 0.001, "hinge anchor");
            assert!((q[1] - v.face.point(1., 1.)).length() < 0.001, "fore bottom");
            assert!((q[3] - v.front.point(0., 1.)).length() < 0.001, "spine-back bottom");
            let expected = q[3] + (q[1] - q[0]);
            assert!((q[2] - expected).length() < 0.001, "deep corner affine");
            // 凸性与非退化：连续边叉积同号且每条边非零——
            // 反向/交叉/尖角折叠的足迹不能通过。
            let cross = |a: Pos2, b: Pos2, c: Pos2| (b - a).x * (c - b).y - (b - a).y * (c - b).x;
            let signs: Vec<f32> = (0..4).map(|i| cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4])).collect();
            assert!(signs.iter().all(|s| *s > 0.01) || signs.iter().all(|s| *s < -0.01),
                "foot quad crosses or folds: {signs:?}");
            for i in 0..4 {
                assert!((q[i] - q[(i + 1) % 4]).length() > 1., "degenerate edge {i}");
            }
            // 与顶边平移法的差异必须非零，否则旧实现也能通过、证伪失效。
            let naive = q[3] + v.face.horizontal;
            assert!((q[2] - naive).length() > 0.5, "bottom edge must diverge from top vector");
        }
    }

    #[test]
    fn floor_shadow_normals_point_outward_for_all_yaw_weights() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(820., 1180.));
        for step in 0..=40 {
            let focus = step as f32 * 0.1;
            for v in geometry_wide(rect, 5, focus, 1., false) {
                let parts = floor_shadow_parts(&v);
                let c = (parts.corners[0].to_vec2() + parts.corners[2].to_vec2()) * 0.5;
                for i in 0..4 {
                    let inward = (parts.corners[i].to_vec2() - c).dot(parts.normals[i]);
                    assert!(inward >= -0.01, "inward normal at focus {focus} lane {} corner {i}", v.lane);
                }
            }
        }
    }

    #[test]
    fn shelf_ledge_matches_book_bottoms_and_stays_inside_area() {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(820., 1180.));
        let volumes = geometry_wide(rect, 5, 2., 1., false);
        let (ledge_y, ledge_bottom) = shelf_ledge(rect, &volumes).expect("ledge");
        assert!(ledge_bottom > ledge_y, "facade has positive depth");
        assert!(ledge_bottom <= rect.bottom() - 1.9, "ledge stays inside area");
        for v in &volumes {
            let deep = foot_quad(v).iter().map(|pt| pt.y).fold(f32::NEG_INFINITY, f32::max);
            assert!(deep + 2.9 <= ledge_bottom, "bottom {deep} pierces facade {ledge_bottom}");
        }
        // 顶缘必须真的对应某一本书的底角（窗口为空时退到全体书）。
        let nearest = volumes
            .iter()
            .map(|v| (v.front.point(0., 1.).y - ledge_y).abs())
            .fold(f32::MAX, f32::min);
        assert!(nearest < 12., "ledge line far from every book bottom: {nearest}");
        assert_eq!(shelf_ledge(rect, &[]), None, "empty shelf has no ledge");
    }
}
