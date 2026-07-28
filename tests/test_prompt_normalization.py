import importlib.util
import pathlib
import unittest


MODULE_PATH = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "insightslm-illustrated-video-service.py"
SPEC = importlib.util.spec_from_file_location("insightslm_illustrated_video_service", MODULE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError(f"Unable to load module spec from {MODULE_PATH}")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PromptNormalizationTest(unittest.TestCase):
    def assert_style_profile(self, prompt: str, *, expected_phrases: tuple[str, ...], forbidden_phrases: tuple[str, ...]) -> None:
        lowered = prompt.lower()
        self.assertIn("style profile", lowered)
        self.assertIn("medium:", lowered)
        self.assertIn("palette:", lowered)
        self.assertIn("line/camera:", lowered)
        self.assertIn("composition:", lowered)
        self.assertIn("lighting:", lowered)
        self.assertIn("avoid:", lowered)
        self.assertIn("cross-style negatives:", lowered)
        self.assertIn("scene:", lowered)
        self.assertEqual(lowered.count("portrait 9:16 vertical composition"), 1)
        self.assertIn("no readable text", lowered)
        for phrase in expected_phrases:
            self.assertIn(phrase, lowered)
        for phrase in forbidden_phrases:
            self.assertNotIn(phrase, lowered)

    def test_dirty_prompt_restyls_from_scene_only(self) -> None:
        dirty = (
            "comic book illustration, graphic illustration, comic art, graphic novel art, bold ink outlines, dramatic shading, "
            "editorial illustration, digital illustration, clean contour lines, muted earth tones, book-cover clarity, "
            "visual scene in English: a scientist at a cluttered desk in a rain-soaked laboratory with papers and glassware"
        )

        prompt = MODULE.build_style_prompt(dirty, "comics", "portrait")

        self.assert_style_profile(
            prompt,
            expected_phrases=("comic", "bold black outlines", "halftone dots", "saturated primary colors"),
            forbidden_phrases=("muted earth tones", "paper granulation", "diffuse daylight", "flat vector illustration"),
        )
        self.assertIn(
            "scene: a scientist at a cluttered desk in a rain-soaked laboratory with papers and glassware",
            prompt,
        )

    def test_restyling_uses_scene_clause_not_previous_style_block(self) -> None:
        first = MODULE.build_style_prompt(
            "a scientist at a cluttered desk in a rain-soaked laboratory with papers and glassware",
            "illustration",
            "portrait",
        )
        second = MODULE.build_style_prompt(first, "comics", "portrait")

        self.assert_style_profile(
            second,
            expected_phrases=("comic", "bold black outlines", "halftone dots"),
            forbidden_phrases=("digital illustration", "muted earth tones", "paper grain", "paper granulation"),
        )
        self.assertIn(
            "scene: a scientist at a cluttered desk in a rain-soaked laboratory with papers and glassware",
            second,
        )

    def test_visible_description_drops_single_clear_frame_boilerplate(self) -> None:
        dirty = (
            "A woman in an archive holding a map; single clear frame, preserve the scene facts, "
            "no readable text;; single clear frame, preserve the scene facts, no readable text"
        )

        self.assertEqual(
            MODULE.styled_slide_description(dirty, "illustration", "landscape"),
            "A woman in an archive holding a map",
        )

    def test_style_profiles_are_visually_distinct_and_mutually_exclusive(self) -> None:
        scene = "a scientist at a cluttered desk in a rain-soaked laboratory with papers and glassware"

        comics = MODULE.build_style_prompt(scene, "comics", "portrait")
        watercolor = MODULE.build_style_prompt(scene, "watercolor", "portrait")
        noir = MODULE.build_style_prompt(scene, "noir", "portrait")
        minimal = MODULE.build_style_prompt(scene, "minimal", "portrait")

        self.assert_style_profile(
            comics,
            expected_phrases=("bold black outlines", "halftone dots", "saturated primary colors", "hard rim light"),
            forbidden_phrases=("transparent watercolor washes", "monochrome silver", "flat vector illustration", "paper granulation"),
        )
        self.assert_style_profile(
            watercolor,
            expected_phrases=("transparent watercolor washes", "paper granulation", "diffuse daylight", "airy asymmetrical composition"),
            forbidden_phrases=("bold black outlines", "halftone dots", "monochrome silver", "flat vector illustration"),
        )
        self.assert_style_profile(
            noir,
            expected_phrases=("monochrome silver", "chiaroscuro", "deep pools of shadow", "rain-slick surfaces"),
            forbidden_phrases=("transparent watercolor washes", "halftone dots", "flat vector illustration", "saturated primary colors"),
        )
        self.assert_style_profile(
            minimal,
            expected_phrases=("flat vector illustration", "large negative space", "few shapes", "even soft studio light"),
            forbidden_phrases=("transparent watercolor washes", "halftone dots", "chiaroscuro", "saturated primary colors"),
        )

        self.assertNotEqual(comics, watercolor)
        self.assertNotEqual(comics, noir)
        self.assertNotEqual(comics, minimal)
        self.assertNotEqual(watercolor, noir)
        self.assertNotEqual(watercolor, minimal)
        self.assertNotEqual(noir, minimal)


if __name__ == "__main__":
    unittest.main()
