--[[
NEOVIM CONFIGURATION
]]
--[[
BASIC EDITING CONFIGURATION
]]

vim.opt.compatible = false
-- allow unsaved background buffers and remember marks/undo for them
vim.opt.hidden = true
-- remember more commands and search history
vim.opt.history = 10000
vim.opt.expandtab = true
vim.opt.tabstop = 4
vim.opt.shiftwidth = 4
vim.opt.softtabstop = 4
vim.opt.autoindent = true
vim.opt.laststatus = 2
vim.opt.showmatch = true
vim.opt.incsearch = true
vim.opt.hlsearch = true
-- make searches case-sensitive only if they contain upper-case characters
vim.opt.ignorecase = true
vim.opt.smartcase = true
-- highlight current line
vim.opt.cursorline = true
vim.opt.cmdheight = 2
vim.opt.switchbuf = "useopen"
vim.opt.numberwidth = 5
vim.opt.showtabline = 2
vim.opt.winwidth = 79
-- Use the user's default shell (usually zsh)
vim.opt.shell = "zsh"

require("tmux-session-state").setup()

-- keep more context when scrolling off the end of a buffer
vim.opt.scrolloff = 3
-- Store temporary files in a central spot
vim.opt.backup = true
vim.opt.backupdir = { "~/.vim-tmp", "~/.tmp", "~/tmp", "/var/tmp", "/tmp" }
vim.opt.directory = { "~/.vim-tmp", "~/.tmp", "~/tmp", "/var/tmp", "/tmp" }
-- allow backspacing over everything in insert mode
vim.opt.backspace = "indent,eol,start"
-- display incomplete commands
vim.opt.showcmd = true
-- Enable highlighting for syntax
vim.cmd("syntax on")
-- Enable file type detection.
-- Use the default filetype settings, so that mail gets 'tw' set to 72,
-- 'cindent' is on in C files, etc.
-- Also load indent files, to automatically do language-dependent indenting.
vim.cmd("filetype plugin indent on")
-- use emacs-style tab completion when selecting files, etc
vim.opt.wildmode = "longest,list"
-- make tab completion for files/buffers act like bash
vim.opt.wildmenu = true
vim.g.mapleader = " "
-- Fix slow O inserts
vim.opt.timeout = true
vim.opt.timeoutlen = 1000
vim.opt.ttimeoutlen = 100
-- Show line numbers
vim.opt.number = true

-- Use the system clipboard
vim.opt.clipboard = "unnamedplus"

-- Function to toggle relative/absolute line numbers
local function number_toggle()
    if vim.opt.relativenumber:get() then
        vim.opt.number = true
        vim.opt.relativenumber = false
    else
        vim.opt.relativenumber = true
        vim.opt.number = false
    end
end

vim.keymap.set("n", "<C-n>", number_toggle, { noremap = true })

-- Reload current file
vim.keymap.set("n", "<leader>r", ":e!<CR>", { noremap = true, silent = true })

-- Open fzf file search
vim.keymap.set("n", "<leader>o", ":FzfLua files<CR>", { noremap = true, silent = true })

-- Open fzf buffer and tab search
vim.keymap.set("n", "<leader>bb", ":FzfLua buffers<CR>", { noremap = true, silent = true })
vim.keymap.set("n", "<leader>tt", ":FzfLua tabs<CR>", { noremap = true, silent = true })

-- Search the current directory
vim.keymap.set("n", "<leader>f", ":FzfLua live_grep<CR>", { noremap = true, silent = true })

-- Open fzf git status (modified files)
vim.keymap.set("n", "<leader>g", ":FzfLua git_status<CR>", { noremap = true, silent = true })

-- Toggle Markdown rendering
vim.keymap.set(
    "n",
    "<leader>mt",
    ":RenderMarkdown toggle<CR>",
    { noremap = true, silent = true, desc = "Toggle Markdown rendering" }
)

if vim.env.HOP_TOPIC_NVIM == "1" then
    vim.keymap.set("n", "<leader>qq", function()
        if #vim.api.nvim_list_uis() > 1 then
            vim.cmd("detach")
        else
            vim.cmd("quit")
        end
    end, { noremap = true, silent = true, desc = "Close topic editor UI" })
end

vim.g.airline_powerline_fonts = 1

--[[
NEOVIM-SPECIFIC SETTINGS
]]

vim.opt.termguicolors = true
