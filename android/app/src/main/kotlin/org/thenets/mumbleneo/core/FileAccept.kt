package org.thenets.mumbleneo.core

/**
 * An <input type=file accept="…">, as the MIME types a document picker
 * understands (Intent.EXTRA_MIME_TYPES). A wildcard like "image/any" stays one; ".png"
 * goes through `extensionToMime` (MimeTypeMap on the device); anything
 * unknown widens the pick to every file, as a browser would rather than
 * refuse it.
 */
object FileAccept {
    private val mime = Regex("^[a-z0-9.+-]+/([a-z0-9.+-]+|\\*)$")

    fun mimeTypes(accept: Array<String>?, extensionToMime: (String) -> String?): List<String> {
        val out = linkedSetOf<String>()
        accept.orEmpty().flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.forEach { a ->
            when {
                a.startsWith('.') -> out += extensionToMime(a.substring(1)) ?: return listOf("*/*")
                mime.matches(a) -> out += a
                else -> return listOf("*/*")
            }
        }
        return if (out.isEmpty()) listOf("*/*") else out.toList()
    }
}
