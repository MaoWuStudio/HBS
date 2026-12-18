// SPDX-License-Identifier: MPL-2.0
// Synthetic 2x3 images, generated with Pillow. Invalid PNG retains a valid chunk CRC; JPEG/GIF/WebP retain headers but lack decodable pixels.
export const validViewImageFixtures = [
  {
    "name": "png",
    "mediaType": "image/png",
    "width": 2,
    "height": 3,
    "base64": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAFUlEQVR4nGPUiGrawsDAwMAEIlAYACmiAb4AdYzrAAAAAElFTkSuQmCC"
  },
  {
    "name": "jpeg",
    "mediaType": "image/jpeg",
    "width": 2,
    "height": 3,
    "base64": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDj6KKK9k8Y/9k="
  },
  {
    "name": "gif",
    "mediaType": "image/gif",
    "width": 2,
    "height": 3,
    "base64": "R0lGODdhAgADAIEAAChaggAAAAAAAAAAACwAAAAAAgADAAAIBgABCBwYEAA7"
  },
  {
    "name": "webp",
    "mediaType": "image/webp",
    "width": 2,
    "height": 3,
    "base64": "UklGRh4AAABXRUJQVlA4TBEAAAAvAYAAEAdQraJUsLSBiOh/AAA="
  },
  {
    "name": "animated-gif",
    "mediaType": "image/gif",
    "width": 2,
    "height": 3,
    "base64": "R0lGODlhAgADAIEAAChaggAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgADAAAIBgABCBwYEAAh+QQBFAABACwAAAAAAgADAIHIKBQAAAAAAAAAAAAIBgABCBwYEAA7"
  },
  {
    "name": "animated-webp",
    "mediaType": "image/webp",
    "width": 2,
    "height": 3,
    "base64": "UklGRogAAABXRUJQVlA4WAoAAAASAAAAAQAAAgAAQU5JTQYAAAAAAAAAAABBTk1GKgAAAAAAAAAAAAEAAAIAAGQAAAJWUDhMEQAAAC8BgAAQB1CtolSwtIGI6H8AAEFOTUYqAAAAAAAAAAAAAQAAAgAAyAAAAlZQOEwRAAAALwGAABAHUJQil6LmgYjofwAA"
  },
  {
    "name": "progressive-exif-jpeg",
    "mediaType": "image/jpeg",
    "width": 2,
    "height": 3,
    "base64": "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUAQEAAAAAAAAAAAAAAAAAAAAE/9oADAMBAAIQAxAAAAGOGC//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAn//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AX//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AX//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/An//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEA//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q=="
  }
] as const

export const invalidViewImageFixtures = [
  {
    "name": "png-broken-pixels",
    "mediaType": "image/png",
    "width": 2,
    "height": 3,
    "base64": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAFUlEQVT/nGPUiGrawsDAwMAEIlAYACmiAb5bIZcQAAAAAElFTkSuQmCC"
  },
  {
    "name": "jpeg-missing-scan",
    "mediaType": "image/jpeg",
    "width": 2,
    "height": 3,
    "base64": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9k="
  },
  {
    "name": "gif-missing-frame",
    "mediaType": "image/gif",
    "width": 2,
    "height": 3,
    "base64": "R0lGODdhAgADAIEAADs="
  },
  {
    "name": "webp-missing-frame",
    "mediaType": "image/webp",
    "width": 2,
    "height": 3,
    "base64": "UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAAQAAAgAA"
  }
] as const
