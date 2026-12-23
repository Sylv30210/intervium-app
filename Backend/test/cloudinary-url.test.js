import test from "node:test";
import assert from "node:assert/strict";

import { cloudinaryAssetReference } from "../services/storage.js";

test("extrait le public ID d'une URL Cloudinary authentifiée signée et versionnée", () => {
    const url = "https://res.cloudinary.com/example/image/authenticated/s--signature--/v1784896972/intervium/signatures/signature__authenticated.png";
    assert.deepEqual(cloudinaryAssetReference(url), {
        publicId: "intervium/signatures/signature__authenticated",
        format: "png",
        type: "authenticated",
    });
});

test("extrait le public ID d'une ancienne URL Cloudinary upload versionnée", () => {
    const url = "https://res.cloudinary.com/example/image/upload/v1784896972/intervium/photos/photo.webp";
    assert.deepEqual(cloudinaryAssetReference(url), {
        publicId: "intervium/photos/photo",
        format: "webp",
        type: "upload",
    });
});
