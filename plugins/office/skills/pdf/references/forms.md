# Fill and verify PDF forms

Inspect with `pdf.py inspect` before and after editing. `forms.fields` is the canonical field tree; `forms.widgets` describes page annotations and inherited values. Resolve `forms.warnings` for affected fields. An appearance can show text even when its logical field is missing, duplicated or stale.

For an ordinary AcroForm, clone the complete document and fill all pages:

```python
from pypdf import PdfReader, PdfWriter

reader = PdfReader(source)
writer = PdfWriter()
writer.clone_document_from_reader(reader)
fields = writer.get_fields() or {}
missing = set(values) - set(fields)
if missing:
    raise ValueError(f'Missing form fields: {sorted(missing)}')
writer.update_page_form_field_values(None, values, auto_regenerate=False)
with open(output, 'wb') as stream:
    writer.write(stream)
```

Read checkbox/radio export states before choosing values (often `/Yes` and `/Off`, but names vary). Do not assume that an arbitrary string is a valid button state. Font coverage also matters inside form appearances; a font used by the page body does not automatically become the form font.

If canonical fields are missing, inspect each widget's `/Parent` and `/Kids` ancestry before using `reattach_fields()`. Do not blindly reattach a widget with the same name as a separate existing canonical field: that can introduce duplicate names. Repair only after identifying the actual structure.

After saving, reopen and check every expected field's `/V`, all its widgets' effective values, and their usable normal appearance `/AP /N`. For buttons, verify `/AS` matches the selected export state. Run `pdf.py render` and inspect all affected pages; a nonempty appearance stream can still contain stale or clipped text. Neither `/NeedAppearances` nor a successful screenshot proves logical field correctness.

Keep forms interactive by default. When the user requests a static copy, paint the values for **all** populated fields before removing all widgets and the `/AcroForm` tree. In pypdf, `flatten=True` paints appearances but does not itself remove every widget. Reopen the flattened copy and require zero remaining widgets and no form tree, then render it. Preserve the original interactive file.

Ordinary rewriting invalidates signatures. XFA and signature fields need a workflow appropriate to those formats; report their presence rather than claiming standard AcroForm filling preserves them.
