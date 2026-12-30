use gpui::{Img, ObjectFit, RenderImage, Styled, StyledImage, Window, img, px};
use image::{Frame, Rgba, RgbaImage};
use resvg::{
    tiny_skia::{Pixmap, Transform},
    usvg,
};
use std::sync::Arc;

const WIDTH: f32 = 105.;
const HEIGHT: f32 = 37.;
const LOGO: &[u8] = include_bytes!("../plugins/web/liup-light.svg");

fn dimensions(dpi_scale: f32) -> (u32, u32) {
    // Match GPUI Window::paint_image rounding, including fractional DPI.
    (
        (WIDTH * dpi_scale).ceil() as u32,
        (HEIGHT * dpi_scale).ceil() as u32,
    )
}

// Integrate coverage across each physical pixel in premultiplied space.
// GPUI's color atlas expects straight BGRA, including at translucent edges.
fn raster(width: u32, height: u32) -> RgbaImage {
    const S: u32 = 4;
    let tree = usvg::Tree::from_data(LOGO, &usvg::Options::default()).expect("embedded LiUp SVG");
    let (w, h) = ((width * S) as f32, (height * S) as f32);
    let size = tree.size();
    let scale = (w / size.width()).min(h / size.height());
    let transform = Transform::from_row(
        scale,
        0.,
        0.,
        scale,
        (w - size.width() * scale) / 2.,
        (h - size.height() * scale) / 2.,
    );
    let mut pixmap = Pixmap::new(width * S, height * S).unwrap();
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    let pixels = pixmap.data();
    RgbaImage::from_fn(width, height, |x, y| {
        let mut sums = [0u32; 4];
        for dy in 0..S {
            let start = (((y * S + dy) * width * S + x * S) * 4) as usize;
            for sample in pixels[start..start + 4 * S as usize].chunks_exact(4) {
                for (sum, channel) in sums.iter_mut().zip(sample) {
                    *sum += u32::from(*channel);
                }
            }
        }
        let [r, g, b, a] = sums;
        if a == 0 {
            return Rgba([0; 4]);
        }
        let straight = |v: u32| ((255 * v + a / 2) / a) as u8;
        Rgba([
            straight(b),
            straight(g),
            straight(r),
            ((a + S * S / 2) / (S * S)) as u8,
        ])
    })
}

#[derive(Default)]
pub struct Brand(Option<Arc<RenderImage>>);

impl Brand {
    pub fn element(&mut self, window: &mut Window) -> Img {
        let (width, height) = dimensions(window.scale_factor());
        if self
            .0
            .as_ref()
            .is_some_and(|image| image.size(0) != gpui::size(width.into(), height.into()))
        {
            let _ = window.drop_image(self.0.take().unwrap());
        }
        let image = self.0.get_or_insert_with(|| {
            Arc::new(RenderImage::new(vec![Frame::new(raster(width, height))]))
        });
        img(image.clone())
            .object_fit(ObjectFit::Fill)
            .w(px(WIDTH))
            .h(px(HEIGHT))
            .flex_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn logo_has_full_color_and_partial_edge_coverage_at_each_scale() {
        for (scale, expected) in [
            (1., (105, 37)),
            (1.25, (132, 47)),
            (1.5, (158, 56)),
            (2., (210, 74)),
        ] {
            assert_eq!(dimensions(scale), expected);
            let image = raster(expected.0, expected.1);
            assert!(image.pixels().any(|p| p.0 == [18, 27, 237, 255]));
            assert!(image.pixels().any(|p| p.0 == [29, 27, 27, 255]));
            assert!(image.pixels().filter(|p| (15..240).contains(&p[3])).count() > 200);
        }
    }
}
