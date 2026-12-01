// These 35 loose images are byte-matched to the Chinese Main patch. The
// archive members at the same names remain available in grp.pak / IC/grp.pak.
// Match by path, byte length and a content-specific validator from the local
// SHA-256 origin, the pinned Hub catalog or the single-part R2 objects. A mod
// or another translation may legitimately reuse every one of these filenames.
const chineseArtwork = {
    'grp/t0100.tga': [1638444, 'bd4fb4fcdc7283879d50736419219130d950a7bbc0646b359202a3f184f4cf38', 'd5a1e025d05ef8cba81b88eb2659220dc7ca293ada732215fc89603f23480060', 'fb51b5e2bc358c7c979f2bfb4c7dacb4'],
    'grp/t0200.tga': [368684, 'bb236c1383ecc83dcf0c058d0257c4f893f82ac7bc9ae9e22ecffc5c1e8c6ea6', 'ce2b1ea9c821bd2e30787871b29222aac34627eeec12ffbf062f042eb6f5267e', '2e919afb26a8005200b8776ffd23d560'],
    'grp/sys_00011.tga': [470060, '0a08f7a090ddc229cceb1a692ad361c6a4f05ffea76038932f12910bdb696cbe', '6460496cc4f19ba1d399bf5676dc8351eccd4f162ee7df70a06ccfda5f3e9919', '084d1d4d5c1ed2a961ea44a53647caec'],
    'grp/sys_00012.tga': [146476, '3d970fd48c378ed34f2e5f083d1f488c0107cd64d4196c0daec606a04900959b', 'd832433a43f0139b2bc5151439235753e91de7053cc64719ed9314a94018adaf', '33556414e6a8c464e5b48475facdd5a0'],
    'grp/sys_00015.tga': [143404, '4a58b3c58f721fb6895d041437fd6cbb7154e4d7955e5f56e3be0dd0c49ad029', '3c5813c3498d7098eabe1af15ce21428deb6ec6258633ae8868cc7bf18635dbf', '2cb44f1c7ca386a49db82bfa3cb2e9d4'],
    'grp/sys_00101.tga': [153644, '91a8fd42f45efc8403f1d947f52d67837f5e886c7b9d8578944e3317bdc1c8c4', '4aff0e874a65bb39cc64b96e3f427f040b13d6870da9267b142307f18c265c08', '72b6e923126bb1e320560ad091e42cc4'],
    'grp/sys_01010.tga': [970796, '3f6529d9eb70fd3b469c4384bd01414ee7e32feb6e31a3ebe1732c9743e1314b', '99ddc635b8c881616476971c5e8d56bbdae7127a13aabbf4a876a454d26d0402', 'e4dd812dbebf748750d6a4dfc818c204'],
    'grp/sys_01016.tga': [380972, '8b8282374d2cbb09b814e16009de5e477a9919f440d29e0fc6da11fc7d44b716', 'eb64b85eceb28a8818f925f6168543df63ea23ce3f87454d1c29201d00053ff8', 'e1d0e5aad7b7b6bbe6f5d83d4da8c5d3'],
    'grp/sys_01022.tga': [221228, '024235d763eb82cc2e4daa5d335b79fe58d4428ad3f1f9fd004251577459d4d8', 'b022f3536aaa8f654d05fa7bb6631d2532d759d00487ba3e394db1cdfb980ca8', '9ec6cd2d781bb462c6510616e309dda2'],
    'grp/sys_02031.tga': [7212, '1672df22ac55c9b06de9c8a75c1992966a35f5154ae280af5a86d6b651acb636', '3ced0fc2a2bb1d895151cd0d5c2e22fab90512a7', '3b75db7a4313aace7fdca82f6cbb7e49'],
    'grp/sys_02050.tga': [539180, '0b1e56e20f868aa4e3858b44608195e3b6318e2c18315dd166439a0878421c91', 'a6c3ccca9a4c06e32212cd1772f60ef7ff0a82a68fae1e27735c11de412bb5f0', '4db10a798201f5487390e0fa7b24d29f'],
    'grp/sys_03020.tga': [221228, '60ee1efe11d3161a4ba0189a1bfed45d795f7f1e8dfd7462a13ec4637d330e52', '3b0567ee12c633f09322d9b0933e121c355b7ce456d3f57f6e83cb3b6b2c2c2e', '595dff28bb180d995a45c3eb8fd409a2'],
    'grp/sys_03030.tga': [59948, '5f5640db1c8a421ba2bdbdf2f93425c95d182609e90877bb86796f62896cc14d', '5fd6d32e14b7a6a020e9324caaa443950eb0d759', '579670892885d76a6d5265c6fe311b91'],
    'grp/sys_03040.tga': [815660, '87dc318207bfab90e9fce697286e25057d9063979740bc882602d38128274f4b', '4bf9251001ff39a6603fb5fd5fe65eedb21b1ce8f7145189751e6a4a0137ab4a', '49c97d7a3dbbf9d103c605dd020d094b'],
    'grp/sys_03041.tga': [453164, 'a1bbf674a30b707eb1f96f79d90324d5025c270f00f07b9d18bf38acdbdc4d0f', '0549f4e6da93169739a03eec1e8a0f33cfb9bf032c03c1f1afb612e23cc4671d', '828ded5ddbd93d1eacec3cff885f4bce'],
    'grp/sys_03042.tga': [90668, '0ad0f7b3276426f8d020444a8ad740c256fd580ef3ba0a8dbf710cb9d0bd7123', 'af329dfab5495db8ce1cc5be023791ef4e54b31f', '9aa8f17e37f8bb1cec5b0c701d78af1b'],
    'grp/sys_03100.tga': [1900588, '23996e5655b219a4572e75b8697de1e464375ab4d895741cab49e3671e62d11a', '79d247a7727e8f5d0498e8d6a60bae2e2a231517d140079ae10294c8436eb692', '1a81fb873329222e3f44403b26c8838f'],
    'grp/sys_03101.tga': [1900588, 'a39d63fd01abd5ebcc128b910c401e4cafade0d4223030c1591ceb7e9e8ca1a0', 'c9458eeccc4570adba29fc1168787e64a7d40b86904c9282a9d77c1aa2f6c1f7', '533711fbcd5c0b1940fbe67bcafc7b0f'],
    'grp/sys_03102.tga': [1900588, 'cd58f51e461b191bff0b73b6ab6349f2f4e45ed6ef13484bb045b3ef4f8b480b', '8541caef0cb51773a9b1157b99daceebcbc1822eab21927113a86fd3efc2fecc', 'e3c095f15609d881d811cca2f955b9e1'],
    'grp/sys_03200.tga': [1900588, '1bb741a956c9de60b6932c354dba832d14c7b27ef50e2d6bd4c837da57626025', '00f963456bc53e62dc0899b658086d67a804649147e34d5271432390e6806b89', '02698d836bf1398b965c09f50bff2ace'],
    'grp/sys_03201.tga': [1900588, 'a515333106ea066d957969fa8b6561f9fc4ed9a6aa82ce7396b672b5f52b0a7a', 'e586a28faec7e8d6a7a613b1bbf3dde87d83eb2393336e380cfbff23e0aab50a', 'd554246d20e2ce2aaf18f2b88752ee1c'],
    'grp/sys_03210.tga': [1900588, '491665edb2da242611f06ebd96f4251b35502821ea76d10c2544df1c6f028aa6', 'ad190de380a853cca8c2685875688fa862ec86204a267e4bfb8de64397c984df', 'd55129fd512250e55fdc407c31e57fad'],
    'grp/sys_03211.tga': [1900588, '68f6b9d77d74ce49605d22db5c9f808bd5b7b3ff36739079a785257acd2d46fb', '28401688cdcdd063e7a0ec97037d29e7563aca11fdfb8aaaeadc45ffe587001b', '9eda775f26e45cc32a7ccd5eaac3433a'],
    'grp/sys_03220.tga': [1900588, '37ec21769ec46848af76a79cdff701e12c438dd5883bde7f9fba233e4f9e7f33', '972670920c0956e8dacbd433abee74f56b088f3852bd0eae69bf4f9f819e897a', '6e6fbd99050c3fdbefbee559c61a6cfc'],
    'grp/sys_03221.tga': [1900588, '474ed439422c677cabf48f1803f8fc0ba46cf072eb0919a0a13748cbf23dc76a', 'ac5f36b212dd44f9b2ac00b898bedede6aef13cf69f94e3fe7e20f23f050bb2a', '58c49fe1b8906c20b41fdb82517662e6'],
    'grp/sys_04021.tga': [46124, '548c86ee59d7ea43e6517222c1e00b24bd263bb4d5ea19c23b5accfaeb288343', '122e56bf59a3283cc002b3f829f91230292691cb', '17301a033411039269a1e5b2087965ea'],
    'grp/sys_05021.tga': [46124, 'fe887e387468f43a59c0930b31f4b39d1ed244162e7599e330acc41669324ecd', '3570baa66da17ecc3619152a9c3b9b2db0f773e9', 'a03f37c1abe46f98287ac1b22ab5b8c8'],
    'grp/sys_05301.tga': [442412, 'b449882f9ba6fef36db66f963411f064a1be03d1169ea9e2cabfbad0deecd77e', '7b649d72ebe23e997ebfe3bb1250b73090f0f6118772625c951bd5d3bedf2ccc', 'ef9498c9dd5ed13c9dcdd7790465c2c9'],
    'grp/sys_06021.tga': [46124, '47ff374aa02d9ba3f12f91c7a550490b244dd9a6796022aabd28fb16257a508c', '0a04d1001868e8813b5ae36bb912f9ac0d10bd15', '1d68fdee3ce9d9b375d8a5c10e15ceaf'],
    'grp/sys_07020.tga': [76844, '41a9c70511866d183ed0fffa7910909c9683f011433e9557d5836cb325d155c9', '119e3988c42f1cd260a21544d2e3a3da306c6bb8', 'd7edc12aba811819b5e93e5bb018e972'],
    'grp/sys_07021.tga': [46124, '5c2da825b1c81fe0b55252011874ba30647132a6ecb860a47a3e14a5433f79ba', '8c376528046f6d5c04fadee0f942959809008845', 'c0657ec2971c59ba6a95f475cd3bf42f'],
    'grp/sys_1002.tga': [922642, '14c21394e4e6e478d241401a981d9c1259f08d2334dbac618f3858368e522857', 'e41374d81919322168a517db742511ce0eb1a84a57ee9d13f4c5685dc4cd536d', '4c1633e1da643d9bb228ddbcc9198005'],
    'grp/sys_1100.tga': [169522, '99443f4fc8691a68f41cdde573f2127e9815fcee542a93c0070a71ab5e0ed14f', '08c866037df8d42d78ed6761376b0d8ba90a927d23738f4ce7ed27f9e401aa36', '132c91137de4a430b4de994b128f9e16'],
    'grp/sys_1101.tga': [233890, 'f82e87d7ecf3da92ed49b16ee403c4081db9843f8749d7ccc9dc6a7a6c441fd6', '139e99f7eb97d2c2be5e3bf4da7eeeed38aba896a2119f9ada89f60310b5cc0d', '4ad10e42b19cbf8353c3fb3f6bfee368'],
    'grp/sys_1200.tga': [128746, 'e4ff40d14d5f43f7baecc5ac378f0daa6845d7647cea0900233aa5140dd2fcd6', '91df2884623da84308f01a2d27cb5eb0e266efdce8cdd62327125fbc8b58425c', '106c2beabebf71866b6b41a8aba354c4'],
};

export function availableGameLanguages(manifest) {
    const names = new Set(manifest.files.filter(file => file.size > 0).map(file => file.path.toLowerCase()));
    if (!names.has('grp.pak')) return [];
    const languages = [];
    if (names.has('ck-gal.pak') && names.has('fon.pak')) languages.push('zh-CN');
    if (!names.has('script.pak')) return languages;
    if (names.has('fnt.pak')) languages.push('ja-JP');
    // en.pak can carry its own fnt group. The shared loader validates the
    // scene/font members in the selected archives before entering the game.
    if (names.has('en.pak')) languages.push('en-US');
    // The prepared UA script bank contains separate main and IC groups and
    // uses a separate atlas bank. The English base alone is shared by both
    // PC patches and is not evidence of a Ukrainian translation.
    if (names.has('ua.pak') && names.has('font_ua.pak')) languages.push('uk-UA');
    return languages;
}

export function gameLanguageManifest(manifest, language) {
    if (!availableGameLanguages(manifest).includes(language))
        throw new RangeError('Game language missing from this resource set: ' + language);
    if (language === 'zh-CN') return manifest;
    const files = manifest.files.filter(file => {
        // Both root and IC accept grp/ overrides from the same PC patch.
        const path = file.path.toLowerCase().replace(/^ic\//, '');
        if (!Object.hasOwn(chineseArtwork, path)) return true;
        const [size, ...validators] = chineseArtwork[path];
        return file.size !== size || !validators.some(tag => file.etag === '"' + tag + '"');
    });
    return { ...manifest, files };
}
