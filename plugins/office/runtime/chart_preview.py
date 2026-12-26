# SPDX-License-Identifier: MPL-2.0
"""Preserve signed bar lengths on affected engines, on private view copies only."""
import re
from zipfile import ZipFile

from lxml import etree as ET

from document_files import create_output_directory, write_parts
from workbook_ooxml import parse_workbook_xml

_C = '{http://schemas.openxmlformats.org/drawingml/2006/chart}'
_CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'


def _keep_sign(node):
    # OOXML invertIfNegative is a *color* switch. In affected chart2 builds
    # BarChart::createShapes uses fabs(value) instead. A missing flag can
    # default to true in both the series and the point model.
    flag = node.find(_C + 'invertIfNegative')
    if flag is None:
        tags = ('idx',) if node.tag == _C + 'dPt' else ('idx', 'order', 'tx', 'spPr')
        preceding = {_C + tag for tag in tags}
        after = max((i + 1 for i, child in enumerate(node) if child.tag in preceding), default=0)
        flag = ET.Element(_C + 'invertIfNegative')
        node.insert(after, flag)
    elif flag.get('val') in ('0', 'false'):
        return False
    flag.set('val', '0')
    return True


def preview_source(snapshot, renderer_version, private_root):
    """Return a separate rendering input plus evidence. Never modify the supplied file."""
    if not re.search(r'(?:^|\s)(?:25|26)\.', renderer_version):
        return snapshot, None
    changed = {}
    with ZipFile(snapshot) as package:
        members = set(package.namelist())
        manifest = parse_workbook_xml(package.read('[Content_Types].xml'))
        for item in manifest:
            if item.get('ContentType') != _CHART or not item.get('PartName'):
                continue
            name = item.get('PartName').lstrip('/')
            if name not in members:
                continue
            chart = parse_workbook_xml(package.read(name))
            adjusted = False
            for group in chart.iter(_C + 'barChart', _C + 'bar3DChart'):
                for series in group.iterchildren(_C + 'ser'):
                    adjusted |= _keep_sign(series)
                    for point in series.iterchildren(_C + 'dPt'):
                        adjusted |= _keep_sign(point)
            if adjusted:
                changed[name] = ET.tostring(chart, encoding='UTF-8', xml_declaration=True)
        if not changed:
            return snapshot, None
        work = create_output_directory(private_root, 'view-')
        view = work / snapshot.name
        write_parts(package, view, changed)
    return view, {'type': 'signed_bar_preview', 'parts': sorted(changed),
                  'note': 'Preview only: negative bars keep their sign. Inverted negative fill colors can differ.'}
