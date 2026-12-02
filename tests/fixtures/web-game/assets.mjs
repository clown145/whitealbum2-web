// Solid-color title layers match the HTML's expected aspect ratios.
export const fixtureArtwork = {
    'title-logo.webp': Buffer.from('UklGRjIAAABXRUJQVlA4TCYAAAAv78JvAAfQiyaUpf8BAUnS//2BEf3P+M9//vOf//znP//5z/8RAQ==', 'base64'),
    'title-background.webp': Buffer.from('UklGRlIAAABXRUJQVlA4TEUAAAAv/8TVAAdQ+8pXv/8BAUnS//9hRP8z/vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+/xEA', 'base64'),
};

export const fixtureFile = path => ({ path, size: 1, etag: '"fixture"', url: './' + path });
export const fixtureFiles = ['grp.pak', 'ck-gal.pak', 'fon.pak', 'script.pak', 'fnt.pak'].map(fixtureFile);
