from app.services.extraction import chunk_text, extract_text_from_bytes


def test_chunk_text():
    chunks = chunk_text("word " * 500, chunk_size=100, overlap=20)
    assert len(chunks) > 1
    assert all(len(c) <= 100 for c in chunks)


def test_extract_plain_text():
    text = extract_text_from_bytes("note.txt", "text/plain", b"Hello Cipher Vault")
    assert "Hello Cipher Vault" in text
