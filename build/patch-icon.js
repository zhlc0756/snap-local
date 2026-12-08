'use strict';

const fs = require('fs');
const path = require('path');
const {
  NtExecutable,
  NtExecutableResource,
  Resource,
  Data,
} = require('resedit');

const root = path.resolve(__dirname, '..');
const exePath = path.join(root, 'dist', 'SnapLocal.exe');
const icoPath = path.join(root, 'build', 'icon.ico');

const exe = fs.readFileSync(exePath);
const nt = new NtExecutable.from(exe, { ignoreCert: true });

// Build as a Windows GUI application so double-clicking does not open a
// console window. The tray icon owns the stop/restart/exit controls.
nt.newHeader.optionalHeader.subsystem = 2;
const res = NtExecutableResource.from(nt);
const iconFile = Data.IconFile.from(fs.readFileSync(icoPath));
const pkgVersion = JSON.parse(
  fs.readFileSync(path.join(root, 'package.json'), 'utf8')
).version;
const versionParts = String(pkgVersion).split('.').map((n) => Number(n) || 0);

Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  1,
  1033,
  iconFile.icons.map((icon) => icon.data)
);

// Replace the inherited Node.js version resource with product metadata.
const versions = Resource.VersionInfo.fromEntries(res.entries);
if (versions.length) {
  const vi = versions[0];
  vi.setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      CompanyName: 'SnapLocal',
      FileDescription: 'SnapLocal 局域网手机拍照直存',
      FileVersion: `${pkgVersion}.0`,
      InternalName: 'SnapLocal',
      LegalCopyright: 'Free to use',
      OriginalFilename: 'SnapLocal.exe',
      ProductName: 'SnapLocal',
      ProductVersion: pkgVersion,
    }
  );
  vi.setFileVersion(
    versionParts[0] || 0,
    versionParts[1] || 0,
    versionParts[2] || 0,
    0
  );
  vi.setProductVersion(
    versionParts[0] || 0,
    versionParts[1] || 0,
    versionParts[2] || 0,
    0
  );
  vi.outputToResourceEntries(res.entries);
}

res.outputResource(nt);
fs.writeFileSync(exePath, Buffer.from(nt.generate()));
console.log(`[icon] patched ${exePath}`);
