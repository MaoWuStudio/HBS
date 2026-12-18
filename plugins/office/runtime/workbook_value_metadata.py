# SPDX-License-Identifier: MPL-2.0
"""Merge calculated rich-error values without replacing the original workbook metadata."""
import posixpath
import copy
from lxml import etree as ET
from workbook_ooxml import parse_workbook_xml, NS, TAG, RICH, error_value_metadata

REL = '{http://schemas.openxmlformats.org/package/2006/relationships}'
CONTENT = '{http://schemas.openxmlformats.org/package/2006/content-types}'
CALC = '{http://schemas.microsoft.com/office/spreadsheetml/2018/calcfeatures}'
CALC_EXTENSION = '{B58B0392-4F1F-4190-BB64-5DF3571DCE5F}'
RELATIONSHIPS = {
    'sheetMetadata': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata',
    'rdRichValue': 'http://schemas.microsoft.com/office/2017/06/relationships/rdRichValue',
    'rdRichValueStructure': 'http://schemas.microsoft.com/office/2017/06/relationships/rdRichValueStructure',
}


class ValueMetadataTransfer:
    def __init__(self, original, computed):
        self.original = original
        self.computed = computed
        self.original_errors = error_value_metadata(original)
        self.computed_errors = error_value_metadata(computed)
        self.indices = {record: index for index, record in self.original_errors.items()}
        self.relationships = parse_workbook_xml(original.read('xl/_rels/workbook.xml.rels'))
        self.content_types = parse_workbook_xml(original.read('[Content_Types].xml'))
        self.names = set(original.namelist())
        self.roots = {}
        self.changed = False
        self.used_rich_error = False

    def _part(self, kind, default_path, namespace, local_name, content_type):
        relationship = next((item for item in self.relationships if item.get('Type') == RELATIONSHIPS[kind]), None)
        if relationship is not None:
            if relationship.get('TargetMode') == 'External':
                raise ValueError('工作簿值元数据指向外部资源；未替换原文件。')
            target = relationship.get('Target')
            part = target.lstrip('/') if target.startswith('/') else posixpath.normpath('xl/' + target)
        else:
            part = default_path
            suffix = 1
            while part in self.names:
                part = default_path.removesuffix('.xml') + f'-hbs-{suffix}.xml'
                suffix += 1
            identifiers = {item.get('Id') for item in self.relationships}
            number = len(identifiers) + 1
            while f'rId{number}' in identifiers:
                number += 1
            ET.SubElement(self.relationships, REL + 'Relationship', Id=f'rId{number}',
                          Type=RELATIONSHIPS[kind], Target=posixpath.relpath(part, 'xl'))
            ET.SubElement(self.content_types, CONTENT + 'Override', PartName='/' + part, ContentType=content_type)
        if part not in self.roots:
            root = parse_workbook_xml(self.original.read(part)) if part in self.names else ET.Element(namespace + local_name, nsmap={None: namespace[1:-1]})
            if root.tag != namespace + local_name:
                raise ValueError('工作簿值元数据结构无效；未替换原文件。')
            self.roots[part] = root
            self.names.add(part)
        return self.roots[part]

    @staticmethod
    def _metadata_child(root, name):
        child = root.find(TAG + name)
        if child is None:
            child = ET.Element(TAG + name)
            later = {'metadataTypes': {'metadataStrings', 'mdxMetadata', 'futureMetadata', 'cellMetadata', 'valueMetadata', 'extLst'},
                     'valueMetadata': {'extLst'}}[name]
            following = next((item for item in root.iterchildren('*') if ET.QName(item).localname in later), None)
            root.insert(root.index(following) if following is not None else len(root), child)
        return child

    def _append_error(self, record):
        metadata = self._part('sheetMetadata', 'xl/metadata.xml', TAG, 'metadata',
                              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml')
        values = self._part('rdRichValue', 'xl/richData/rdrichvalue.xml', RICH, 'rvData',
                            'application/vnd.ms-excel.rdrichvalue+xml')
        structures = self._part('rdRichValueStructure', 'xl/richData/rdrichvaluestructure.xml', RICH, 'rvStructures',
                                'application/vnd.ms-excel.rdrichvaluestructure+xml')
        types = self._metadata_child(metadata, 'metadataTypes')
        kind = next((index for index, item in enumerate(types, 1) if item.get('name') == 'XLRICHVALUE'), None)
        if kind is None:
            ET.SubElement(types, TAG + 'metadataType', name='XLRICHVALUE', minSupportedVersion='120000',
                          copy='1', pasteAll='1', pasteValues='1', merge='1', splitFirst='1', rowColShift='1',
                          clearFormats='1', clearComments='1', assign='1', coerce='1')
            kind = len(types)
        types.set('count', str(len(types)))
        keys = tuple((name, value_type) for name, value_type, _ in record)
        structure_index = next((index for index, item in enumerate(structures.findall(RICH + 's'))
                                if item.get('t') == '_error' and tuple((key.get('n'), key.get('t', 'd')) for key in item.findall(RICH + 'k')) == keys), None)
        if structure_index is None:
            structure_index = len(structures.findall(RICH + 's'))
            structure = ET.SubElement(structures, RICH + 's', t='_error')
            for name, value_type in keys:
                ET.SubElement(structure, RICH + 'k', n=name, t=value_type)
        structures.set('count', str(len(structures.findall(RICH + 's'))))
        rich_index = len(values.findall(RICH + 'rv'))
        value = ET.SubElement(values, RICH + 'rv', s=str(structure_index))
        for _, _, text in record:
            ET.SubElement(value, RICH + 'v').text = text
        values.set('count', str(len(values.findall(RICH + 'rv'))))
        future = next((item for item in metadata.findall(TAG + 'futureMetadata') if item.get('name') == 'XLRICHVALUE'), None)
        if future is None:
            future = ET.Element(TAG + 'futureMetadata', name='XLRICHVALUE')
            following = next((item for item in metadata if item.tag in {TAG + 'cellMetadata', TAG + 'valueMetadata', TAG + 'extLst'}), None)
            metadata.insert(metadata.index(following) if following is not None else len(metadata), future)
        future_index = len(future.findall(TAG + 'bk'))
        block = ET.SubElement(future, TAG + 'bk')
        extension = ET.SubElement(ET.SubElement(block, TAG + 'extLst'), TAG + 'ext', uri='{3e2802c4-a4d2-4d8b-9148-e3be6c30e623}')
        ET.SubElement(extension, RICH + 'rvb', i=str(rich_index))
        future.set('count', str(len(future.findall(TAG + 'bk'))))
        value_metadata = self._metadata_child(metadata, 'valueMetadata')
        ET.SubElement(ET.SubElement(value_metadata, TAG + 'bk'), TAG + 'rc', t=str(kind), v=str(future_index))
        value_metadata.set('count', str(len(value_metadata.findall(TAG + 'bk'))))
        self.changed = True
        return value_metadata.get('count')

    def transfer(self, cell, result):
        computed_index = result.get('vm')
        if not computed_index:
            if cell.get('vm'):
                raise ValueError(f'无法确认重算是否保留了单元格值元数据：{cell.get("r")}；未覆盖原工作簿。')
            return
        record = self.computed_errors.get(computed_index)
        if record is None:
            raise ValueError(f'重算结果包含无法合并的值元数据：{cell.get("r")}；候选文件与原工作簿已保留。')
        self.used_rich_error = True
        if record not in self.indices:
            self.indices[record] = self._append_error(record)
        cell.set('vm', self.indices[record])

    def _calculation_identity(self):
        """Copy the actual cache producer's identity, not its user calc settings.

        Excel gates rich-error caches on calcId together with calcFeatures.
        Inventing an Excel version or copying the whole workbook would be wrong.
        """
        root = parse_workbook_xml(self.original.read('xl/workbook.xml'))
        computed = parse_workbook_xml(self.computed.read('xl/workbook.xml'))
        source_properties, calculated_properties = root.find(TAG + 'calcPr'), computed.find(TAG + 'calcPr')
        if calculated_properties is not None and calculated_properties.get('calcId') is not None:
            if source_properties is None:
                source_properties = ET.Element(TAG + 'calcPr')
                extensions = root.find(TAG + 'extLst')
                root.insert(root.index(extensions) if extensions is not None else len(root), source_properties)
            source_properties.set('calcId', calculated_properties.get('calcId'))
        computed_features = computed.find(f's:extLst/s:ext[@uri="{CALC_EXTENSION}"]/{CALC}calcFeatures', NS)
        extensions = root.find(TAG + 'extLst')
        extension = next((item for item in extensions if item.get('uri') == CALC_EXTENSION), None) if extensions is not None else None
        if extension is not None:
            for old in extension.findall(CALC + 'calcFeatures'):
                extension.remove(old)
        if computed_features is not None:
            if extensions is None:
                extensions = ET.SubElement(root, TAG + 'extLst')
            if extension is None:
                extension = ET.SubElement(extensions, TAG + 'ext', uri=CALC_EXTENSION)
            extension.append(copy.deepcopy(computed_features))
        elif extension is not None and not len(extension):
            extensions.remove(extension)
            if not len(extensions):
                root.remove(extensions)
        return root

    def parts(self):
        roots = {**self.roots, 'xl/_rels/workbook.xml.rels': self.relationships, '[Content_Types].xml': self.content_types} if self.changed else {}
        if self.used_rich_error:
            roots['xl/workbook.xml'] = self._calculation_identity()
        return {name: ET.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True) for name, root in roots.items()}
