package admin

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"strconv"
	"strings"
)

// ExportAttendanceXLSX builds a standards-compliant OOXML .xlsx workbook with two RTL sheets
// using only Go's standard library (zero external dependencies, no Excel HTML warning).
func (m *Manager) ExportAttendanceXLSX(groupFilter, query string, lateMinutes int) ([]byte, error) {
	rows := m.ListAttendance(groupFilter, query)
	summary := m.SummarizeAttendance(groupFilter, query, lateMinutes)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	addFile := func(name, content string) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write([]byte(content))
		return err
	}

	if err := addFile("[Content_Types].xml", xlsxContentTypes); err != nil {
		return nil, err
	}
	if err := addFile("_rels/.rels", xlsxRootRels); err != nil {
		return nil, err
	}
	if err := addFile("xl/workbook.xml", xlsxWorkbook); err != nil {
		return nil, err
	}
	if err := addFile("xl/_rels/workbook.xml.rels", xlsxWorkbookRels); err != nil {
		return nil, err
	}
	if err := addFile("xl/styles.xml", xlsxStyles); err != nil {
		return nil, err
	}
	if err := addFile("xl/worksheets/sheet1.xml", buildLogSheetXML(rows)); err != nil {
		return nil, err
	}
	if err := addFile("xl/worksheets/sheet2.xml", buildSummarySheetXML(summary)); err != nil {
		return nil, err
	}

	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

const xlsxContentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`

const xlsxRootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`

const xlsxWorkbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="گزارش ورود و خروج" sheetId="1" r:id="rId1"/>
    <sheet name="تحلیل حضور" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`

const xlsxWorkbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

// Style indices:
// 0 = default body cell
// 1 = header cell (teal #0F766E fill, white bold font)
// 2 = explicit text cell (@ format, preserves leading zeros like 001234)
// 3 = numeric cell (0.0)
const xlsxStyles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Tahoma"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Tahoma"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="4">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" readingOrder="2"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" readingOrder="2"/></xf>
    <xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" readingOrder="2"/></xf>
    <xf numFmtId="2" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`

func xlsxColName(idx int) string {
	var out string
	for n := idx + 1; n > 0; n = (n - 1) / 26 {
		out = string(rune('A'+(n-1)%26)) + out
	}
	return out
}

func xmlEsc(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func writeInlineStrCell(b *strings.Builder, col, row, styleIdx int, val string) {
	ref := fmt.Sprintf("%s%d", xlsxColName(col), row)
	safe := sanitizeCSVCell(val)
	fmt.Fprintf(b, `<c r="%s" s="%d" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>`, ref, styleIdx, xmlEsc(safe))
}

func writeNumCell(b *strings.Builder, col, row, styleIdx int, val float64) {
	ref := fmt.Sprintf("%s%d", xlsxColName(col), row)
	fmt.Fprintf(b, `<c r="%s" s="%d"><v>%s</v></c>`, ref, styleIdx, strconv.FormatFloat(val, 'f', -1, 64))
}

func buildLogSheetXML(rows []AttendanceRecord) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`)
	b.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`)
	b.WriteString(`<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>`)
	b.WriteString(`<cols><col min="1" max="2" width="22" customWidth="1"/><col min="3" max="3" width="16" customWidth="1"/><col min="4" max="5" width="22" customWidth="1"/><col min="6" max="7" width="16" customWidth="1"/></cols>`)
	b.WriteString(`<sheetData>`)

	headers := []string{"کلاس", "نام کاربر", "نقش", "زمان ورود (UTC)", "زمان خروج (UTC)", "مدت حضور (دقیقه)", "وضعیت"}
	b.WriteString(`<row r="1">`)
	for i, h := range headers {
		writeInlineStrCell(&b, i, 1, 1, h)
	}
	b.WriteString(`</row>`)

	for idx, r := range rows {
		rn := idx + 2
		left := ""
		status := "آنلاین"
		if !r.Active && r.LeftAt != nil {
			left = r.LeftAt.UTC().Format("2006-01-02 15:04:05")
			status = "خارج‌شده"
		}
		mins := float64(int64((float64(r.DurationSec)/60.0)*10+0.5)) / 10.0
		fmt.Fprintf(&b, `<row r="%d">`, rn)
		writeInlineStrCell(&b, 0, rn, 2, r.Group)
		writeInlineStrCell(&b, 1, rn, 2, r.Username)
		writeInlineStrCell(&b, 2, rn, 0, roleLabelFa(r.Role))
		writeInlineStrCell(&b, 3, rn, 2, r.JoinedAt.UTC().Format("2006-01-02 15:04:05"))
		writeInlineStrCell(&b, 4, rn, 2, left)
		writeNumCell(&b, 5, rn, 3, mins)
		writeInlineStrCell(&b, 6, rn, 0, status)
		b.WriteString(`</row>`)
	}
	b.WriteString(`</sheetData></worksheet>`)
	return b.String()
}

func buildSummarySheetXML(summary []AttendanceSummary) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`)
	b.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`)
	b.WriteString(`<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>`)
	b.WriteString(`<cols><col min="1" max="3" width="22" customWidth="1"/><col min="4" max="4" width="16" customWidth="1"/><col min="5" max="6" width="22" customWidth="1"/><col min="7" max="9" width="16" customWidth="1"/></cols>`)
	b.WriteString(`<sheetData>`)

	headers := []string{"کلاس", "نام و نام خانوادگی", "نام کاربری", "نقش", "اولین ورود (UTC)", "آخرین خروج (UTC)", "جمع حضور (دقیقه)", "دفعات ورود", "وضعیت حضور"}
	b.WriteString(`<row r="1">`)
	for i, h := range headers {
		writeInlineStrCell(&b, i, 1, 1, h)
	}
	b.WriteString(`</row>`)

	for idx, s := range summary {
		rn := idx + 2
		firstJoin := ""
		if s.FirstJoin != nil {
			firstJoin = s.FirstJoin.UTC().Format("2006-01-02 15:04:05")
		}
		lastLeave := ""
		if s.Active {
			lastLeave = "آنلاین"
		} else if s.LastLeave != nil {
			lastLeave = s.LastLeave.UTC().Format("2006-01-02 15:04:05")
		}
		fmt.Fprintf(&b, `<row r="%d">`, rn)
		writeInlineStrCell(&b, 0, rn, 2, s.Group)
		writeInlineStrCell(&b, 1, rn, 2, s.DisplayName)
		writeInlineStrCell(&b, 2, rn, 2, s.Username)
		writeInlineStrCell(&b, 3, rn, 0, roleLabelFa(s.Role))
		writeInlineStrCell(&b, 4, rn, 2, firstJoin)
		writeInlineStrCell(&b, 5, rn, 2, lastLeave)
		writeNumCell(&b, 6, rn, 3, s.TotalMinutes)
		writeNumCell(&b, 7, rn, 0, float64(s.Sessions))
		writeInlineStrCell(&b, 8, rn, 0, statusLabelFa(s.Status))
		b.WriteString(`</row>`)
	}
	b.WriteString(`</sheetData></worksheet>`)
	return b.String()
}
