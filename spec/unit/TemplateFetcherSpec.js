/*
 *  Power BI Visual CLI
 *
 *  Copyright (c) Microsoft Corporation
 *  All rights reserved.
 *  MIT License
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy
 *  of this software and associated documentation files (the ""Software""), to deal
 *  in the Software without restriction, including without limitation the rights
 *  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *  copies of the Software, and to permit persons to whom the Software is
 *  furnished to do so, subject to the following conditions:
 *
 *  The above copyright notice and this permission notice shall be included in
 *  all copies or substantial portions of the Software.
 *
 *  THE SOFTWARE IS PROVIDED *AS IS*, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 *  THE SOFTWARE.
 */

"use strict";

import fs from 'fs-extra';
import https from 'https';
import path from 'path';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import JSZip from 'jszip';
import ConsoleWriter from '../../lib/ConsoleWriter.js';
import TemplateFetcher from '../../lib/TemplateFetcher.js';
import FileSystem from '../helpers/FileSystem.js';
import { readdirSyncRecursive } from '../e2e/testUtils.js';

const tempPath = path.join(FileSystem.getTempPath(), 'templateFetcherTest');
const visualName = 'visualName';
// Nested so that entries escaping the visual folder still land inside tempPath
const visualSubPath = ['level1', 'level2', visualName];
const visualPath = path.join(tempPath, ...visualSubPath);

function createZip(entries) {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) {
        if (name.endsWith('/')) {
            zip.folder(name);
        } else {
            zip.file(name, content, { createFolders: false });
        }
    }
    return zip.generateAsync({ type: 'nodebuffer' });
}

async function extractTemplate(entries) {
    const zipPath = path.join(visualPath, 'template.zip');
    fs.writeFileSync(zipPath, await createZip(entries));
    await new TemplateFetcher('circlecard', visualName, undefined)
        .extractFiles({ path: path.relative(process.cwd(), zipPath) });
}

describe("TemplateFetcher", () => {

    beforeEach(() => {
        FileSystem.resetDirectory(tempPath);
        fs.ensureDirSync(visualPath);
        spyOn(ConsoleWriter, 'warning');
    });

    afterAll(() => {
        FileSystem.deleteDirectory(tempPath);
    });

    it("Should extract template files into the visual folder, keeping their subfolders", async () => {
        await extractTemplate({
            'template-main/': null,
            'template-main/package.json': 'package',
            'template-main/pbiviz.json': 'pbiviz',
            'template-main/src/': null,
            'template-main/src/visual.ts': 'visual',
            'template-main/src/components/': null,
            'template-main/src/components/component.tsx': 'component',
            // no folder entry for assets/
            'template-main/assets/icon.png': 'icon'
        });

        expect(readdirSyncRecursive(visualPath).sort()).toEqual([
            '/assets/icon.png',
            '/package.json',
            '/pbiviz.json',
            '/src/components/component.tsx',
            '/src/visual.ts',
            '/template.zip'
        ]);
        expect(fs.readFileSync(path.join(visualPath, 'package.json'), 'utf8')).toBe('package');
        expect(fs.readFileSync(path.join(visualPath, 'src', 'components', 'component.tsx'), 'utf8')).toBe('component');
        expect(ConsoleWriter.warning).not.toHaveBeenCalled();
    });

    it("Should not write template entries outside of the visual folder", async () => {
        await extractTemplate({
            'template-main/': null,
            'template-main/package.json': 'package',
            '../evil.txt': 'evil',
            'template-main/..\\evil-backslash.txt': 'evil',
            '/evil-absolute.txt': 'evil',
            'C:/evil-drive.txt': 'evil'
        });

        const visualPrefix = `/${visualSubPath.join('/')}/`;
        const filesOutside = readdirSyncRecursive(tempPath).filter(file => !file.startsWith(visualPrefix));
        expect(filesOutside).toEqual([]);
        expect(fs.readFileSync(path.join(visualPath, 'package.json'), 'utf8')).toBe('package');
        expect(ConsoleWriter.warning).toHaveBeenCalled();
    });

    describe("creating a visual", () => {
        const outsidePath = path.join(tempPath, 'outside');
        const template = {
            'template-main/': null,
            'template-main/pbiviz.json': JSON.stringify({ visual: {} }),
            'template-main/src/': null,
            'template-main/src/visual.ts': 'visual'
        };
        let startPath;

        // Answers the template request with the given archive, or fails it without one
        function serveTemplate(archive) {
            https.get.and.callFake((url, onResponse) => {
                const request = new EventEmitter();
                process.nextTick(() => archive
                    ? onResponse(Readable.from([archive]))
                    : request.emit('error', new Error('Download failed')));
                return request;
            });
        }

        beforeEach(() => {
            fs.outputFileSync(path.join(visualPath, 'old.txt'), 'old');
            fs.outputFileSync(path.join(outsidePath, 'keep.txt'), 'keep');
            // The visual folder is created relative to the current directory
            startPath = process.cwd();
            process.chdir(path.dirname(visualPath));
            spyOn(https, 'get');
            spyOn(TemplateFetcher.prototype, 'runNpmInstall').and.resolveTo(true);
            spyOn(ConsoleWriter, 'info');
            spyOn(ConsoleWriter, 'blank');
        });

        afterEach(() => {
            process.chdir(startPath);
        });

        it("Should name the visual like the bundled templates do", async () => {
            serveTemplate(await createZip(template));

            await new TemplateFetcher('circlecard', 'My Visual', undefined).fetch();

            expect(readdirSyncRecursive('myVisual').sort()).toEqual(['/pbiviz.json', '/src/visual.ts']);
            expect(fs.readJsonSync(path.join('myVisual', 'pbiviz.json')).visual.guid).toMatch(/^myVisual[0-9A-F]{32}$/);
            expect(fs.readdirSync('.').sort()).toEqual(['myVisual', visualName]);
        });

        const unsafeNames = {
            'the current folder': '.',
            'the parent folder': '..',
            'a relative path': '../../outside',
            'an absolute path': outsidePath
        };
        for (const [description, name] of Object.entries(unsafeNames)) {
            it(`Should reject ${description} as the visual name before changing anything, even with force`, () => {
                const filesBefore = readdirSyncRecursive(tempPath);

                expect(() => new TemplateFetcher('circlecard', name, undefined, true).fetch()).toThrowError(/^The visual name can/);

                expect(https.get).not.toHaveBeenCalled();
                expect(readdirSyncRecursive(tempPath)).toEqual(filesBefore);
                expect(fs.readdirSync('.')).toEqual([visualName]);
            });
        }

        it("Should reject an existing visual folder without force, like the bundled templates", () => {
            const fetcher = new TemplateFetcher('circlecard', visualName, undefined);

            expect(() => fetcher.fetch()).toThrowError('This visual already exists. Use force to overwrite.');

            expect(https.get).not.toHaveBeenCalled();
            expect(readdirSyncRecursive(visualPath)).toEqual(['/old.txt']);
            expect(fs.readdirSync('.')).toEqual([visualName]);
        });

        it("Should replace an existing visual folder with force", async () => {
            serveTemplate(await createZip(template));

            await new TemplateFetcher('circlecard', visualName, undefined, true).fetch();

            expect(readdirSyncRecursive(visualPath).sort()).toEqual(['/pbiviz.json', '/src/visual.ts']);
            expect(fs.readJsonSync(path.join(visualPath, 'pbiviz.json')).visual.guid).toMatch(/^visualName[0-9A-F]{32}$/);
            expect(fs.readdirSync('.')).toEqual([visualName]);
        });

        it("Should not follow a link left in the old folder", async () => {
            // A junction on Windows, which needs no admin rights; a symlink elsewhere
            fs.symlinkSync(outsidePath, path.join(visualPath, 'src'), 'junction');
            serveTemplate(await createZip(template));

            await new TemplateFetcher('circlecard', visualName, undefined, true).fetch();

            expect(fs.lstatSync(path.join(visualPath, 'src')).isSymbolicLink()).toBe(false);
            expect(fs.readFileSync(path.join(visualPath, 'src', 'visual.ts'), 'utf8')).toBe('visual');
            expect(readdirSyncRecursive(outsidePath)).toEqual(['/keep.txt']);
        });

        it("Should keep the existing visual folder if the download fails", async () => {
            serveTemplate();
            spyOn(fs, 'createWriteStream').and.callThrough();

            await expectAsync(new TemplateFetcher('circlecard', visualName, undefined, true).fetch()).toBeRejectedWithError('Download failed');

            expect(fs.createWriteStream.calls.mostRecent().returnValue.closed).withContext('the template file is closed').toBeTrue();
            expect(readdirSyncRecursive(visualPath)).toEqual(['/old.txt']);
            expect(fs.readdirSync('.')).toEqual([visualName]);
        });

        it("Should keep the existing visual folder if the download is not a template", async () => {
            serveTemplate(Buffer.from('Not Found'));

            await expectAsync(new TemplateFetcher('circlecard', visualName, undefined, true).fetch()).toBeRejected();

            expect(readdirSyncRecursive(visualPath)).toEqual(['/old.txt']);
            expect(fs.readdirSync('.')).toEqual([visualName]);
        });

        it("Should put the existing visual folder back if the template can't be moved in", async () => {
            serveTemplate(await createZip(template));
            const rename = fs.rename;
            spyOn(fs, 'rename').and.callFake((from, to) => fs.existsSync(path.join(from, 'pbiviz.json'))
                ? Promise.reject(new Error('Rename failed'))
                : rename(from, to));

            await expectAsync(new TemplateFetcher('circlecard', visualName, undefined, true).fetch()).toBeRejectedWithError('Rename failed');

            expect(readdirSyncRecursive(visualPath)).toEqual(['/old.txt']);
            expect(fs.readdirSync('.')).toEqual([visualName]);
        });
    });
});
