import copy
import unittest

from host import valid_jury_fields


class PublicJuryFieldsTest(unittest.TestCase):
    def test_accepts_only_public_evidence_for_phase_three(self):
        item = {"tx": "0x" + "f"*64, "bradburyPhase": 3, "decision": "2", "deadline": 123,
                "rounds": [{"index": 0, "committed": 1, "revealed": 1, "result": 1,
                            "jurors": [{"address": "0x" + "a"*40, "vote": 1}]}],
                "history": [{"decision": "1", "deadline": 99, "status": "Accepted",
                             "result": {"verdict":"approve","reasoning":"Public ruling"}}],
                "quote": {"bond": "1610", "funding": "2000000000000016638"}}
        self.assertTrue(valid_jury_fields(item))
        self.assertFalse(valid_jury_fields(dict(item, bradburyPhase=2)))
        for field in ["round", "juror", "history", "quote"]:
            changed = copy.deepcopy(item)
            part = {"round":changed["rounds"][0], "juror":changed["rounds"][0]["jurors"][0],
                    "history":changed["history"][0]["result"], "quote":changed["quote"]}[field]
            part["privateJournal"] = "sensitive"
            self.assertFalse(valid_jury_fields(changed), field)
        changed = copy.deepcopy(item)
        changed["rounds"][0]["revealed"] = 2
        self.assertFalse(valid_jury_fields(changed))
