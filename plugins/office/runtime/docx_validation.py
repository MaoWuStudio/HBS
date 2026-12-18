# SPDX-License-Identifier: MPL-2.0
"""DOCX checks beyond ZIP integrity/XML syntax; never rewrite the source."""
from lxml import etree

MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006'


def validate_docx(archive):
    issues = []
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    for name in archive.namelist():
        if not name.endswith(('.xml', '.rels')):
            continue
        root = etree.fromstring(archive.read(name), parser)
        for element in root.iter():
            references = []
            for attribute in ('Ignorable', 'MustUnderstand'):
                references.extend((attribute, prefix) for prefix in element.get(f'{{{MC}}}{attribute}', '').split())
            for attribute in ('PreserveElements', 'PreserveAttributes', 'ProcessContent'):
                references.extend((attribute, token.split(':', 1)[0]) for token in element.get(f'{{{MC}}}{attribute}', '').split() if ':' in token)
            if element.tag == f'{{{MC}}}Choice':
                references.extend(('Requires', prefix) for prefix in element.get('Requires', '').split())
            for attribute, prefix in references:
                if prefix != 'xml' and prefix not in element.nsmap:
                    issue = {'code': 'undeclared_compatibility_prefix', 'part': name, 'attribute': attribute, 'prefix': prefix}
                    if issue not in issues:
                        issues.append(issue)
    return {'status': 'invalid' if issues else 'passed', 'issues': issues,
            'scope': 'ZIP/XML and markup-compatibility namespace references; not a complete OOXML schema or visual-layout check.',
            'nextAction': 'Repair a copy using namespace-aware XML handling, preserving declarations referenced in attribute values. Re-run inspect before rendering; do not remove compatibility attributes merely to hide the error.' if issues else 'Render with an accessible engine and inspect page images before claiming visual verification.'}
