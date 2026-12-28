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
import path from 'path';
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

async function extractTemplate(entries) {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) {
        if (name.endsWith('/')) {
            zip.folder(name);
        } else {
            zip.file(name, content, { createFolders: false });
        }
    }
    const zipPath = path.join(visualPath, 'template.zip');
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));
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

    describe("with an existing visual folder", () => {
        const outsidePath = path.join(tempPath, 'outside');
        let startPath;

        beforeEach(() => {
            fs.outputFileSync(path.join(visualPath, 'old.txt'), 'old');
            // The visual folder is created relative to the current directory
            startPath = process.cwd();
            process.chdir(path.dirname(visualPath));
        });

        afterEach(() => {
            process.chdir(startPath);
        });

        it("Should reject it without force, like the bundled templates", () => {
            const fetcher = new TemplateFetcher('circlecard', visualName, undefined);

            expect(() => fetcher.createVisualFolder()).toThrowError('This visual already exists. Use force to overwrite.');
            expect(readdirSyncRecursive(visualPath)).toEqual(['/old.txt']);
        });

        it("Should replace it with an empty folder with force", () => {
            const folder = new TemplateFetcher('circlecard', visualName, undefined, true).createVisualFolder();

            expect(path.resolve(folder)).toBe(visualPath);
            expect(fs.readdirSync(visualPath)).toEqual([]);
        });

        it("Should not extract through a link left in the old folder", async () => {
            fs.outputFileSync(path.join(outsidePath, 'keep.txt'), 'keep');
            // A junction on Windows, which needs no admin rights; a symlink elsewhere
            fs.symlinkSync(outsidePath, path.join(visualPath, 'src'), 'junction');

            new TemplateFetcher('circlecard', visualName, undefined, true).createVisualFolder();
            await extractTemplate({
                'template-main/': null,
                'template-main/src/visual.ts': 'visual'
            });

            expect(fs.lstatSync(path.join(visualPath, 'src')).isSymbolicLink()).toBe(false);
            expect(fs.readFileSync(path.join(visualPath, 'src', 'visual.ts'), 'utf8')).toBe('visual');
            expect(readdirSyncRecursive(outsidePath)).toEqual(['/keep.txt']);
        });
    });
});
