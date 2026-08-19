local M = {}

local metadata_keys = {
    "@nvim_restore_version",
    "@nvim_restore_kind",
    "@nvim_pid",
}

local function tmux(args)
    local command = { "tmux" }
    vim.list_extend(command, args)
    return vim.system(command, { text = true }):wait()
end

local function publish()
    local pane = vim.env.TMUX_PANE
    if vim.env.TMUX == nil or pane == nil or #vim.api.nvim_list_uis() == 0 then
        return
    end

    local pid = tostring(vim.fn.getpid())
    local kind = vim.env.HOP_TOPIC_NVIM == "1" and "hop-topic" or "generic"
    local values = {
        ["@nvim_restore_version"] = "1",
        ["@nvim_restore_kind"] = kind,
        ["@nvim_pid"] = pid,
    }
    for _, key in ipairs(metadata_keys) do
        if tmux({ "set-option", "-p", "-t", pane, key, values[key] }).code ~= 0 then
            return
        end
    end

    vim.api.nvim_create_autocmd("VimLeavePre", {
        once = true,
        callback = function()
            local current = tmux({ "show-options", "-pqv", "-t", pane, "@nvim_pid" })
            if current.code ~= 0 or vim.trim(current.stdout) ~= pid then
                return
            end
            for _, key in ipairs(metadata_keys) do
                tmux({ "set-option", "-pu", "-t", pane, key })
            end
        end,
    })
end

function M.setup()
    if vim.v.vim_did_enter == 1 then
        publish()
    else
        vim.api.nvim_create_autocmd("VimEnter", { once = true, callback = publish })
    end
end

return M
