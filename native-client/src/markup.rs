use nsh_core::element::Painter;
use nsh_core::prelude::*;

type Stroke = Vec<(f32, f32)>;

pub(crate) fn overlay(
    marking: Signal<bool>,
    drawing: Signal<Vec<Stroke>>,
    dragging: Signal<bool>,
) -> impl IntoElement {
    let image_bounds = signal((0.0_f32, 0.0_f32, 0.0_f32));
    let extend_stroke = move |position| {
        let Some(point) = image_point(position, image_bounds.get_untracked()) else {
            dragging.set(false);
            return;
        };
        drawing.update(|strokes| {
            if let Some(stroke) = strokes.last_mut() {
                append_point(stroke, point);
            }
        });
    };
    nsh_core::element::canvas(move || {
        let (left, top, side) = image_bounds.get();
        drawing.with(|strokes| {
            let mut painter = Painter::new()
                .stroke_color(nsh_core::color::rgb(0xef4444))
                .fill_color(nsh_core::color::rgb(0xef4444))
                .line_width(3.0);
            for stroke in strokes {
                if let Some((&(x, y), rest)) = stroke.split_first() {
                    let (x, y) = (left + x * side, top + y * side);
                    if rest.is_empty() {
                        painter = painter
                            .begin_path()
                            .arc(x, y, 1.5_f32, 0.0_f32, std::f32::consts::TAU)
                            .fill();
                        continue;
                    }
                    painter = painter.begin_path().move_to(x, y);
                    for &(x, y) in rest {
                        painter = painter.line_to(left + x * side, top + y * side);
                    }
                    painter = painter.stroke();
                }
            }
            painter
        })
    })
    .absolute()
    .left(px(0.0))
    .top(px(0.0))
    .w_full()
    .h_full()
    .pointer_events(move || {
        if marking.get() {
            nsh_core::PointerEvents::Auto
        } else {
            nsh_core::PointerEvents::None
        }
    })
    .on_layout(move |bounds: &nsh_core::geometry::Bounds<Points>| {
        let width = f32::from(bounds.size.width);
        let height = f32::from(bounds.size.height);
        let side = width.min(height);
        let fit = ((width - side) / 2.0, (height - side) / 2.0, side);
        if image_bounds.get_untracked() != fit {
            image_bounds.set(fit);
        }
    })
    .on_press_down(move |event: &nsh_core::PressEvent| {
        if !marking.get_untracked() || event.clicks == 0 {
            return;
        }
        if let Some(point) = image_point(event.position, image_bounds.get_untracked()) {
            drawing.update(|strokes| {
                if strokes.len() < 128 {
                    strokes.push(vec![point]);
                    dragging.set(true);
                }
            });
        }
    })
    .on_mouse_move(move |event: &nsh_core::MouseEvent| {
        if !dragging.get_untracked() {
            return;
        }
        if event.pressed_button != Some(nsh_core::MouseButton::Left) {
            dragging.set(false);
            return;
        }
        extend_stroke(event.position);
    })
    .on_press_up(move |_: &nsh_core::PressEvent| dragging.set(false))
    .on_mouse_up(move |event: &nsh_core::MouseEvent| {
        if dragging.get_untracked() && event.button == Some(nsh_core::MouseButton::Left) {
            extend_stroke(event.position);
            dragging.set(false);
        }
    })
    .on_mouse_leave(move |_: &nsh_core::MouseEvent| dragging.set(false))
}

fn append_point(stroke: &mut Stroke, point: (f32, f32)) {
    if stroke.len() < 2048 && stroke.last() != Some(&point) {
        stroke.push(point);
    }
}

fn image_point(
    position: nsh_core::geometry::Point<Points>,
    (left, top, side): (f32, f32, f32),
) -> Option<(f32, f32)> {
    if side <= 0.0 {
        return None;
    }
    let x = (f32::from(position.x) - left) / side;
    let y = (f32::from(position.y) - top) / side;
    ((0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)).then_some((x, y))
}

#[cfg(test)]
#[test]
fn repeated_move_and_release_coordinates_do_not_turn_a_dot_into_a_line() {
    let origin = (0.25, 0.75);
    let end = (0.5, 0.5);
    let mut stroke = vec![origin];
    append_point(&mut stroke, origin);
    assert_eq!(stroke, [origin]);
    append_point(&mut stroke, end);
    append_point(&mut stroke, end);
    assert_eq!(stroke, [origin, end]);
}

#[cfg(test)]
#[test]
fn markup_uses_image_coordinates_after_window_resize() {
    use nsh_core::geometry::point;

    let original = (100.0, 0.0, 400.0);
    let resized = (0.0, 50.0, 200.0);
    assert_eq!(
        image_point(point(px(200.0), px(300.0)), original),
        Some((0.25, 0.75))
    );
    assert_eq!(
        image_point(point(px(50.0), px(200.0)), resized),
        Some((0.25, 0.75))
    );
    assert_eq!(image_point(point(px(99.0), px(300.0)), original), None);
    assert_eq!(image_point(point(px(50.0), px(49.0)), resized), None);
}
