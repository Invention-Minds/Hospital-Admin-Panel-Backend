import {
  allergyPrintText,
  followUpForSave,
  followUpPrintText,
  VACCINATION_COLUMNS,
  vaccinationPrintRows,
  vaccinationsForSave,
} from '../opd-followup-vaccination';

describe('follow-up', () => {
  it('saves trimmed text; undefined leaves the column alone; blank clears', () => {
    expect(followUpForSave(' 1 week ')).toBe('1 week');
    expect(followUpForSave(undefined)).toBeUndefined();
    expect(followUpForSave('')).toBeNull();
    expect(followUpForSave(null)).toBeNull();
  });

  it('prints the review date for each dropdown option', () => {
    expect(followUpPrintText('5 days', '2026-12-12')).toBe('Review after 5 days (on 17 Dec 2026)');
    expect(followUpPrintText('1 week', '2026-12-12')).toBe('Review after 1 week (on 19 Dec 2026)');
    expect(followUpPrintText('1 month', '2026-12-12')).toBe('Review after 1 month (on 12 Jan 2027)');
    expect(followUpPrintText('3 months', '2026-12-12')).toBe('Review after 3 months (on 12 Mar 2027)');
  });

  it('custom text that is not a period prints as written', () => {
    expect(followUpPrintText('after reports', '2026-12-12')).toBe('Review: after reports');
    expect(followUpPrintText(null, '2026-12-12')).toBeNull();
  });

  it('a date picked on the calendar prints as that date', () => {
    expect(followUpPrintText('2027-01-15', '2026-12-28')).toBe('Review on 15 Jan 2027');
  });
});

describe('allergies print', () => {
  it('prints the drug-allergy answer and other allergies', () => {
    expect(allergyPrintText(true, 'Amoxicillin (rash)', 'Peanuts')).toBe('Known drug allergy: Yes – Amoxicillin (rash)\nFood allergies: Peanuts');
    expect(allergyPrintText(false, 'stale', '')).toBe('Known drug allergy: No');
    expect(allergyPrintText(null, null, 'Dust')).toBe('Food allergies: Dust');
    expect(allergyPrintText(null, null, '  ')).toBeNull();
  });
});

describe('vaccinations', () => {
  const blank = { age: null, dueDate: null, givenOn: null, brand: null, batchNo: null, expiry: null, signedBy: null };

  it('keeps only named vaccines and valid dates', () => {
    const saved = vaccinationsForSave([
      { vaccine: 'BCG', givenOn: '2026-12-12' },
      { vaccine: '  ', givenOn: '2026-12-12' },
      { vaccine: 'OPV 0', givenOn: 'yesterday', dueDate: 'soon', expiry: '03/2028' },
    ]);
    expect(JSON.parse(saved!)).toEqual([
      { ...blank, vaccine: 'BCG', givenOn: '2026-12-12' },
      { ...blank, vaccine: 'OPV 0' },
    ]);
    expect(vaccinationsForSave([])).toBeNull();
    expect(vaccinationsForSave('not json')).toBeNull();
    expect(vaccinationsForSave(undefined)).toBeUndefined();
  });

  it('keeps every card column', () => {
    const saved = vaccinationsForSave([{
      vaccine: 'DTaP/DTwP 1', age: '6 weeks', dueDate: '2026-12-10', givenOn: '2026-12-12',
      brand: 'Hexaxim', batchNo: 'B123', expiry: '2028-03', signedBy: 'Dr. Keerthu',
    }]);
    expect(JSON.parse(saved!)[0]).toEqual({
      vaccine: 'DTaP/DTwP 1', age: '6 weeks', dueDate: '2026-12-10', givenOn: '2026-12-12',
      brand: 'Hexaxim', batchNo: 'B123', expiry: '2028-03', signedBy: 'Dr. Keerthu',
    });
  });

  it('prints table rows in card column order; blanks as —', () => {
    const saved = vaccinationsForSave([
      { vaccine: 'DTaP/DTwP 1', age: '6 weeks', dueDate: '2026-12-10', givenOn: '2026-12-12',
        brand: 'Hexaxim', batchNo: 'B123', expiry: '2028-03', signedBy: 'Dr. Keerthu' },
      { vaccine: 'BCG', givenOn: '2026-12-12' }, // older row: vaccine + date only
    ]);
    expect(VACCINATION_COLUMNS).toEqual(['Age', 'Vaccine', 'Due date', 'Given on', 'Brand', 'Batch / Expiry', 'Signed by']);
    expect(vaccinationPrintRows(saved)).toEqual([
      ['6 weeks', 'DTaP/DTwP 1', '10 Dec 2026', '12 Dec 2026', 'Hexaxim', 'B123 · Exp Mar 2028', 'Dr. Keerthu'],
      ['—', 'BCG', '—', '12 Dec 2026', '—', '—', '—'],
    ]);
    expect(vaccinationPrintRows(null)).toBeNull();
  });
});
