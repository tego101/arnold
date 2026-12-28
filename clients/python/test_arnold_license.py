import json
import pathlib
import unittest

from arnold_license import verify

DATA = json.loads((pathlib.Path(__file__).parent.parent / "test-tokens.json").read_text())


class SharedTokens(unittest.TestCase):
    def test_all(self):
        for case in DATA["cases"]:
            with self.subTest(case["name"]):
                claims = verify(case["token"], public_key=DATA["public_key"], product=DATA["product"], machine_id=DATA["machine_id"],
                                release_date=case.get("release_date"), feature=case.get("feature"))
                self.assertEqual(claims is not None, case["valid"])


if __name__ == "__main__":
    unittest.main()
