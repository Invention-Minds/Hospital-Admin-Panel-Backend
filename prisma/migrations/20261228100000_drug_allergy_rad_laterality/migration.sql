-- OPD note: "Any known drug allergy?" Yes/No + details.
ALTER TABLE `OPDAssessment`
  ADD COLUMN `knownDrugAllergy` BOOLEAN NULL,
  ADD COLUMN `drugAllergyDetails` TEXT NULL;

-- Investigation order: Right / Left / Both per radiology test (JSON object keyed by test id).
ALTER TABLE `InvestigationOrder`
  ADD COLUMN `radLaterality` TEXT NULL;
